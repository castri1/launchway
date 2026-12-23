import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Reply } from "@launchway/platform-shared/testing";
import { describe, expect, it } from "vitest";
import type { AnswersFile } from "./collect.ts";
import { ALL_FLAGS, flat, listTree, NO_GH, session, signsInTo, tempDir } from "./test-helpers.ts";
import { ownVersion } from "./versions.ts";

const VERSION = ownVersion();

interface Seen {
  answersFile?: string;
  answers?: AnswersFile;
}

/** AWS, gh, git and pnpm as the create step meets them; `seen` records the preset's answers file. */
function world(seen: Seen, overrides: Record<string, Reply> = {}) {
  return (line: string): Reply => {
    for (const [prefix, reply] of Object.entries(overrides)) {
      if (line.startsWith(prefix)) return reply;
    }
    if (line.includes("--profile acme-devops")) return signsInTo("123456789012");
    if (line.includes("--profile acme-staging")) return signsInTo("234567890123");
    if (line.startsWith("gh ")) return NO_GH;
    if (line === "git config user.name") return { stdout: "Test Person\n" };
    if (line === "git config user.email") return { stdout: "person@example.net\n" };
    const preset = /--answers=(\S+)/.exec(line)?.[1];
    if (preset !== undefined) {
      seen.answersFile = preset;
      seen.answers = JSON.parse(readFileSync(preset, "utf8")) as AnswersFile;
    }
    return undefined;
  };
}

describe("creating the repository", () => {
  it("runs exactly these commands, writes these files and removes the temporary answers file", async () => {
    const seen: Seen = {};
    const cwd = tempDir();
    const tmp = tempDir();
    const s = await session([...ALL_FLAGS, "--yes"], { cwd, tmp, reply: world(seen) });
    expect(s.stderr).toBe("");
    expect(s.code).toBe(0);

    const target = path.join(cwd, "acme-platform");
    const answersFile = seen.answersFile as string;
    expect(path.dirname(path.dirname(answersFile))).toBe(tmp);
    expect(path.basename(answersFile)).toBe("answers.json");
    expect(existsSync(answersFile)).toBe(false);
    expect(listTree(tmp)).toEqual([]);

    expect(s.events).toEqual([
      "aws sts get-caller-identity --profile acme-devops --output json",
      "aws sts get-caller-identity --profile acme-staging --output json",
      "gh --version",
      "git init -b main",
      `pnpm add -D nx@24.1.1 @launchway/nx@${VERSION}`,
      `pnpm exec nx g @launchway/nx:preset --answers=${answersFile} --no-interactive`,
      "git config user.name",
      "git config user.email",
      "git add -A",
      `git commit -m Initial commit from create-launchway ${VERSION}`,
    ]);
    for (const call of s.calls.slice(3)) expect(call.options.cwd).toBe(target);

    expect(seen.answers).toEqual({
      name: "acme-platform",
      region: "eu-west-1",
      github: { owner: "acme", repo: "acme-platform" },
      devops: { account: "123456789012", alertEmail: "aws-alerts@example.net", budgetUsd: 20 },
      environments: [
        {
          name: "staging",
          account: "234567890123",
          alertEmail: "aws-alerts@example.net",
          budgetUsd: 50,
        },
        { name: "prod", production: true, alertEmail: "aws-alerts@example.net", budgetUsd: 50 },
      ],
      codeowners: ["@acme/platform"],
      example: false,
    });

    // The fake preset writes nothing, so these are create-launchway's own files.
    expect(listTree(target)).toEqual([
      ".launchway",
      path.join(".launchway", "profiles.local.json"),
      "package.json",
      "pnpm-workspace.yaml",
    ]);
    expect(JSON.parse(readFileSync(path.join(target, "package.json"), "utf8"))).toEqual({
      name: "acme-platform",
      private: true,
      packageManager: "pnpm@12.30.1",
    });
    const workspace = readFileSync(path.join(target, "pnpm-workspace.yaml"), "utf8");
    for (const line of [
      "minimumReleaseAge: 4320 # minutes: 3 days",
      "minimumReleaseAgeStrict: true",
      'minimumReleaseAgeExclude:\n  - "@launchway/*"\n  - create-launchway\n',
      "allowBuilds:\n  nx: false",
    ]) {
      expect(workspace).toContain(line);
    }
    // The format of @launchway/platform-shared's profile lookup: account ID → profile.
    expect(
      JSON.parse(readFileSync(path.join(target, ".launchway", "profiles.local.json"), "utf8")),
    ).toEqual({ "123456789012": "acme-devops", "234567890123": "acme-staging" });

    for (const line of [
      "Creating acme-platform in ./acme-platform with create-launchway",
      "Installing Nx and @launchway/nx…\n$ pnpm add -D",
      "  Installed Nx and @launchway/nx (",
      "  Wrote the repository (",
      "  Made the first commit on main (",
      "Created acme-platform in ./acme-platform, with its first commit on main.",
      "       cd acme-platform\n       pnpm check\n",
      "       gh repo create acme/acme-platform --private --source . --push",
      "  2. Fill in the account IDs left for later (prod) in\n     platform/config/environments.ts,",
      "       pnpm account:bootstrap devops && pnpm account:deploy devops",
      "       pnpm account:bootstrap staging && pnpm account:deploy staging",
      "       pnpm account:bootstrap prod && pnpm account:deploy prod",
    ]) {
      expect(s.stdout).toContain(line);
    }
  });

  it("says, after creating the GitHub repository, how to protect main and when to add its IDs", async () => {
    const s = await session([...ALL_FLAGS, "--yes"], { reply: world({}) });
    expect(s.code).toBe(0);
    const steps = s.stdout.slice(s.stdout.indexOf("Next steps:"));
    // The ruleset command for this repository, ready to paste: EOF starts its line.
    const start = steps.indexOf(
      "\n       gh api --method POST repos/acme/acme-platform/rulesets --input - <<'EOF'\n",
    );
    const end = steps.indexOf("\nEOF\n", start);
    expect(start).toBeGreaterThan(steps.indexOf("gh repo create acme/acme-platform"));
    expect(end).toBeGreaterThan(start);
    const body = JSON.parse(steps.slice(steps.indexOf("{", start), end));
    expect(body.rules[2]).toMatchObject({
      type: "pull_request",
      parameters: { required_approving_review_count: 1, require_code_owner_review: true },
    });
    expect(flat(steps)).toContain(
      "Without it CODEOWNERS is only advisory, and any push to main starts the pipelines.",
    );
    // gh wasn't there, so the IDs are unknown: how to check whether they are needed, and add them.
    expect(steps).toContain("gh api repos/acme/acme-platform/actions/oidc/customization/sub");
    expect(steps).toContain("gh api repos/acme/acme-platform --jq '{owner: .owner.id, repo: .id}'");
    expect(steps.indexOf("devops.github.ids")).toBeLessThan(start);
    expect(steps.indexOf("2. ")).toBeGreaterThan(end);
  });

  it("skips the commit, and says how to make it, when git has no identity", async () => {
    const s = await session([...ALL_FLAGS, "--yes"], {
      reply: world({}, { "git config user.email": { status: 1 } }),
    });
    expect(s.code).toBe(0);
    expect(s.events.slice(-2)).toEqual(["git config user.name", "git config user.email"]);
    expect(s.stdout).toContain(
      "Warning: No first commit: git doesn't know who you are (user.name and user.email).",
    );
    expect(s.stdout).toContain("(not committed yet).");
    // How to commit comes after the result, before the next steps.
    const help = s.stdout.slice(s.stdout.indexOf("(not committed yet)."));
    expect(help).toContain("Set your name and email, then make the first commit:");
    expect(help).toContain('git config --global user.email "you@example.com"');
    expect(help).toContain(
      `git add -A && git commit -m "Initial commit from create-launchway ${VERSION}"`,
    );
    expect(help.indexOf("Set your name")).toBeLessThan(help.indexOf("Next steps:"));
  });

  it("removes the temporary answers file when the preset fails, and says what to do", async () => {
    const seen: Seen = {};
    const tmp = tempDir();
    const s = await session([...ALL_FLAGS, "--yes"], {
      tmp,
      reply: (line) => {
        const reply = world(seen)(line);
        return line.startsWith("pnpm exec nx g") ? { status: 1, stderr: "preset failed" } : reply;
      },
    });
    expect(s.code).toBe(1);
    expect(listTree(tmp)).toEqual([]);
    expect(s.stderr).toContain("--no-interactive` failed in");
    expect(s.stderr).toContain("preset failed");
    expect(s.events.some((line) => line.startsWith("git commit"))).toBe(false);
  });

  it("fails with the hook's message when the commit is refused", async () => {
    const s = await session([...ALL_FLAGS, "--yes"], {
      reply: world({}, { "git commit": { status: 1, stderr: "gitleaks is not installed." } }),
    });
    expect(s.code).toBe(1);
    expect(s.stderr).toContain("gitleaks is not installed.");
    expect(s.stderr).toContain("the repository is created; fix what the git hook reports");
  });

  it("asks before creating on a terminal, and writes nothing when the install can't start", async () => {
    const s = await session([...ALL_FLAGS], {
      typed: ["", "", "", "", "", ""], // environments, approvals, region, budgets, example, confirm
      reply: world({}, { "pnpm add": { status: 1, stderr: "ERR_PNPM_FETCH_404" } }),
    });
    expect(s.stdout).toContain("Create acme-platform in ");
    expect(s.code).toBe(1);
    // On a terminal the programs' output goes to a log, kept when one fails: the error shows
    // the failing command, the end of its output and where the log is.
    expect(s.stdout).toContain("Installing Nx and @launchway/nx failed");
    expect(s.stderr).toContain(`\`pnpm add -D nx@24.1.1 @launchway/nx@${VERSION}\` failed in`);
    expect(s.stderr).toContain("ERR_PNPM_FETCH_404");
    expect(s.stderr).toContain("npm_config_registry");
    const log = /Full log: (\S+)/.exec(flat(s.stderr))?.[1] as string;
    expect(readFileSync(log, "utf8")).toContain(
      `$ pnpm add -D nx@24.1.1 @launchway/nx@${VERSION}\nERR_PNPM_FETCH_404`,
    );
    expect(s.calls.find((call) => call.line.startsWith("pnpm add"))?.options.capture).toBe(true);
  });

  it("removes the log on a terminal when everything worked", async () => {
    const tmp = tempDir();
    const s = await session([...ALL_FLAGS, "--yes"], {
      tmp,
      typed: ["", "", "", "", ""], // environments, approvals, region, budgets, example
      reply: world({}),
    });
    expect(s.code).toBe(0);
    expect(listTree(tmp)).toEqual([]);
    expect(s.stdout).toContain("◇  Wrote the repository");
    expect(s.stdout).toContain(
      "└  Created acme-platform in ./acme-platform, with its first commit on main.",
    );
    expect(s.stdout).toContain("\nNext steps:\n");
  });
});
