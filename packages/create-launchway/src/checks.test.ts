import { readFileSync } from "node:fs";
import { parseAwsConfig } from "@launchway/platform-shared";
import { type Events, EXPIRED, fakeRunner, type Reply } from "@launchway/platform-shared/testing";
import { describe, expect, it } from "vitest";
import { checkSignIns, listWords, lookUpGitHubIds, signInReport } from "./checks.ts";
import { AWS_CONFIG, NO_GH, signsInTo } from "./test-helpers.ts";
import { ARROW } from "./ui.ts";

const PROFILES = parseAwsConfig(readFileSync(AWS_CONFIG, "utf8")).profiles;

function runner(reply: (line: string) => Reply) {
  const events: Events = [];
  return { runner: fakeRunner(events, reply), events };
}

describe("checkSignIns", () => {
  it("signs in once per profile and takes the account AWS returns", async () => {
    const { runner: r, events } = runner(() => signsInTo("456789012345"));
    const result = await checkSignIns(r, [
      { slot: "devops", profile: "legacy" },
      { slot: "staging", profile: "acme-staging", account: "456789012345" },
    ]);
    expect(events).toEqual([
      "aws sts get-caller-identity --profile legacy --output json",
      "aws sts get-caller-identity --profile acme-staging --output json",
    ]);
    expect(result.accounts.get("devops")).toBe("456789012345");
    expect(result.errors).toEqual([]);
    expect(result.outcomes.map((o) => o.status)).toEqual(["ok", "ok"]);
    expect(signInReport(result, PROFILES)).toEqual({
      summary: `Signed in: legacy ${ARROW} 456789012345, acme-staging ${ARROW} 456789012345`,
      warnings: [],
      details: [],
      retryable: false,
    });
  });

  it("finds an expired sign-in, and never fails for it", async () => {
    const { runner: r } = runner(() => EXPIRED);
    const result = await checkSignIns(r, [{ slot: "devops", profile: "acme-devops" }]);
    expect(result.errors).toEqual([]);
    expect(result.outcomes).toEqual([
      {
        profile: "acme-devops",
        slots: ["devops"],
        status: "expired",
        message: "Error when retrieving token from sso: Token has expired and refresh failed",
      },
    ]);
    expect(result.accounts.size).toBe(0);
  });

  it("fails when a profile signs in to another account than the one chosen", async () => {
    const { runner: r } = runner(() => signsInTo("999999999999"));
    const result = await checkSignIns(r, [
      { slot: "staging", profile: "acme-staging", account: "234567890123" },
    ]);
    expect(result.errors).toEqual([
      "Profile acme-staging signs in to account 999999999999, but staging was given account 234567890123. Fix: choose the profile of account 234567890123 for staging, or give staging account 999999999999.",
    ]);
  });

  it("warns once when the AWS CLI is missing", async () => {
    const { runner: r, events } = runner(() => ({ status: 127, stderr: "spawn aws ENOENT" }));
    const result = await checkSignIns(r, [
      { slot: "devops", profile: "a" },
      { slot: "staging", profile: "b" },
    ]);
    expect(events).toHaveLength(1);
    expect(result.notChecked).toMatch(/the AWS CLI \(`aws`\) was not found/);
    expect(result.errors).toEqual([]);
    const report = signInReport(result, PROFILES);
    expect(report.warnings).toHaveLength(1);
    expect(report.warnings[0]).toMatch(/^Sign-in not checked: the AWS CLI/);
    expect(report.retryable).toBe(false);
  });
});

describe("signInReport", () => {
  const expired = (profile: string, slot: string) =>
    ({ profile, slots: [slot], status: "expired", message: "Token has expired" }) as const;

  it("gives one warning for every expired sign-in, with one login per shared session", () => {
    const report = signInReport(
      {
        accounts: new Map(),
        errors: [],
        outcomes: [
          { profile: "acme-devops", slots: ["devops"], status: "ok", account: "123456789012" },
          expired("acme-staging", "staging"),
          expired("prod-admin", "prod"),
        ],
      },
      PROFILES,
    );
    expect(report.summary).toBe("Signed in with 1 of 3 profiles");
    expect(report.warnings).toEqual([
      [
        "The AWS sign-in has expired for acme-staging (staging) and prod-admin",
        "(prod). To sign in again, run:",
        "  aws sso login --profile acme-staging",
        "One login covers both: they share the sign-in session acme.",
      ].join("\n"),
    ]);
    expect(report.details).toEqual([
      "aws sts get-caller-identity --profile acme-staging: Token has expired",
      "aws sts get-caller-identity --profile prod-admin: Token has expired",
    ]);
    expect(report.retryable).toBe(true);
  });

  it("says nothing about a shared session the config file doesn't show", () => {
    const report = signInReport(
      {
        accounts: new Map(),
        errors: [],
        outcomes: [expired("legacy", "devops"), expired("acme-staging", "staging")],
      },
      PROFILES,
    );
    expect(report.warnings).toHaveLength(1);
    expect(report.warnings[0]).toContain("  aws sso login --profile legacy\n");
    expect(report.warnings[0]).toContain("  aws sso login --profile acme-staging");
    expect(report.warnings[0]).not.toContain("covers");
  });

  it("keeps AWS's message of another failure for --verbose", () => {
    const result = {
      accounts: new Map(),
      errors: [],
      outcomes: [
        {
          profile: "legacy",
          slots: ["devops", "staging"],
          status: "failed",
          message: "Unable to locate credentials",
        } as const,
      ],
    };
    const quiet = signInReport(result, PROFILES);
    expect(quiet.warnings).toEqual([
      "Profile legacy (devops, staging) could not sign in (--verbose shows AWS's message).",
    ]);
    expect(quiet.warnings.join("")).not.toContain("Unable to locate credentials");
    expect(quiet.details).toEqual([
      "aws sts get-caller-identity --profile legacy: Unable to locate credentials",
    ]);
    expect(signInReport(result, PROFILES, true).warnings).toEqual([
      "Profile legacy (devops, staging) could not sign in.",
    ]);
  });

  it("lists words", () => {
    expect(listWords(["a"])).toBe("a");
    expect(listWords(["a", "b"])).toBe("a and b");
    expect(listWords(["a", "b", "c"])).toBe("a, b and c");
  });
});

describe("lookUpGitHubIds", () => {
  const REPO = { stdout: JSON.stringify({ id: 222, name: "acme-platform", owner: { id: 111 } }) };
  const SUB = "gh api repos/acme/acme-platform/actions/oidc/customization/sub";
  const NOT_FOUND: Reply = { status: 1, stderr: "gh: Not Found (HTTP 404)" };
  const github = (replies: Record<string, Reply>) =>
    runner((line) => (line === "gh --version" ? { stdout: "gh version 2.80.0" } : replies[line]));

  it("writes the IDs when the repository's OIDC tokens use the immutable subject", async () => {
    const { runner: r, events } = github({
      "gh api repos/acme/acme-platform": REPO,
      [SUB]: {
        stdout: JSON.stringify({
          use_default: true,
          use_immutable_subject: true,
          sub_claim_prefix: "repo:acme@111/acme-platform@222",
        }),
      },
    });
    const result = await lookUpGitHubIds(r, "acme", "acme-platform");
    expect(events).toEqual(["gh --version", "gh api repos/acme/acme-platform", SUB]);
    expect(result.ids).toEqual({ owner: 111, repo: 222 });
    expect(result.problem).toBeUndefined();
  });

  it("writes no IDs when the OIDC tokens name the repository", async () => {
    for (const reply of [
      { use_default: true },
      { use_default: true, use_immutable_subject: false },
    ]) {
      const { runner: r } = github({
        "gh api repos/acme/acme-platform": REPO,
        [SUB]: { stdout: JSON.stringify(reply) },
      });
      const result = await lookUpGitHubIds(r, "acme", "acme-platform");
      expect(result.ids).toBeUndefined();
      expect(result.level).toBe("success");
      expect(result.note).toBe("Found acme/acme-platform on GitHub.");
      expect(result.detail).toMatch(/trusts it by name/);
    }
  });

  it("warns, without IDs, when gh can't read the OIDC subject", async () => {
    const { runner: r } = github({
      "gh api repos/acme/acme-platform": REPO,
      [SUB]: { status: 1, stderr: "gh: Resource not accessible (HTTP 403)" },
    });
    const result = await lookUpGitHubIds(r, "acme", "acme-platform");
    expect(result.ids).toBeUndefined();
    expect(result.level).toBe("warn");
    expect(result.note).toMatch(/couldn't read its OIDC settings/);
    expect(result.detail).toMatch(/HTTP 403/);
  });

  it("goes on without IDs when gh is not installed", async () => {
    const { runner: r, events } = runner(() => NO_GH);
    const result = await lookUpGitHubIds(r, "acme", "acme-platform");
    expect(events).toEqual(["gh --version"]);
    expect(result.ids).toBeUndefined();
    expect(result.level).toBe("warn");
    expect(result.note).toMatch(/^GitHub CLI \(gh\) not found/);
  });

  it("checks the owner when the repository doesn't exist yet", async () => {
    const { runner: r, events } = github({
      "gh api repos/acme/new-repo": NOT_FOUND,
      "gh api users/acme": { stdout: JSON.stringify({ login: "acme", type: "Organization" }) },
    });
    const result = await lookUpGitHubIds(r, "acme", "new-repo");
    expect(events).toEqual(["gh --version", "gh api repos/acme/new-repo", "gh api users/acme"]);
    expect(result.ids).toBeUndefined();
    expect(result.problem).toBeUndefined();
    expect(result.level).toBe("info");
    expect(result.ownerType).toBe("Organization");
    expect(result.note).toBe(
      "acme/new-repo doesn't exist on GitHub yet; that's fine: pnpm github:setup, in the new repository, creates it and pushes.",
    );
  });

  it("fails when GitHub has no such owner", async () => {
    const { runner: r } = github({
      "gh api repos/acme-typo/new-repo": NOT_FOUND,
      "gh api users/acme-typo": NOT_FOUND,
    });
    const result = await lookUpGitHubIds(r, "acme-typo", "new-repo");
    expect(result.problem).toMatch(/GitHub has no user or organization named acme-typo/);
  });

  it("warns, never fails, when gh can't tell (not signed in, no network)", async () => {
    const offline: Reply = { status: 1, stderr: "error connecting to api.github.com" };
    const signedOut: Reply = {
      status: 4,
      stderr: "To get started with GitHub CLI, please run:  gh auth login",
    };
    for (const replies of [
      { "gh api repos/acme/new-repo": signedOut },
      { "gh api repos/acme/new-repo": NOT_FOUND, "gh api users/acme": offline },
    ]) {
      const { runner: r } = github(replies);
      const result = await lookUpGitHubIds(r, "acme", "new-repo");
      expect(result.problem).toBeUndefined();
      expect(result.ids).toBeUndefined();
      expect(result.level).toBe("warn");
      expect(result.detail).toMatch(/gh auth login|error connecting/);
    }
  });
});
