import { type Events, EXPIRED, fakeRunner, type Reply } from "@launchway/platform-shared/testing";
import { describe, expect, it } from "vitest";
import { checkSignIns, lookUpGitHubIds } from "./checks.ts";
import { NO_GH, signsInTo } from "./test-helpers.ts";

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
    expect(result.warnings).toEqual([]);
  });

  it("warns about an expired sign-in, suggesting aws sso login, and never fails for it", async () => {
    const { runner: r } = runner(() => EXPIRED);
    const result = await checkSignIns(r, [{ slot: "devops", profile: "acme-devops" }]);
    expect(result.errors).toEqual([]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("aws sso login --profile acme-devops");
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
    expect(result.warnings[0]).toMatch(/Sign-in not checked: the AWS CLI \(`aws`\) was not found/);
    expect(result.errors).toEqual([]);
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
      expect(result.note).toMatch(/trusts it by name/);
    }
  });

  it("warns, without IDs, when gh can't read the OIDC subject", async () => {
    const { runner: r } = github({
      "gh api repos/acme/acme-platform": REPO,
      [SUB]: { status: 1, stderr: "gh: Resource not accessible (HTTP 403)" },
    });
    const result = await lookUpGitHubIds(r, "acme", "acme-platform");
    expect(result.ids).toBeUndefined();
    expect(result.note).toMatch(/^Warning: .*couldn't read its OIDC subject.*HTTP 403/);
  });

  it("goes on without IDs when gh is not installed", async () => {
    const { runner: r, events } = runner(() => NO_GH);
    const result = await lookUpGitHubIds(r, "acme", "acme-platform");
    expect(events).toEqual(["gh --version"]);
    expect(result.ids).toBeUndefined();
    expect(result.note).toMatch(/^Warning: GitHub CLI \(gh\) not found/);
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
    expect(result.note).toMatch(/acme\/new-repo is not on GitHub yet .*; acme exists/);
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
      expect(result.note).toMatch(/^Warning: /);
    }
  });
});
