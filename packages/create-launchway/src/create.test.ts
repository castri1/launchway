import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { LaunchwayAnswers } from "@launchway/config";
import type { Reply } from "@launchway/platform-shared/testing";
import { describe, expect, it } from "vitest";
import type { AnswersFile } from "./collect.ts";
import { nextSteps } from "./create.ts";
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
      "Next steps (the details are in acme-platform/NEXT-STEPS.md):",
      "  1. Run the checks:                   cd acme-platform && pnpm check\n",
      "  2. Put it on GitHub, protect main:   pnpm github:setup\n",
      "  3. Fill in the IDs left for later:   platform/config/environments.ts (prod)\n",
    ]) {
      expect(s.stdout).toContain(line);
    }
  });

  it("ends with a few short lines, and leaves the details to NEXT-STEPS.md", async () => {
    const s = await session([...ALL_FLAGS, "--yes"], { reply: world({}) });
    expect(s.code).toBe(0);
    const ending = s.stdout.slice(s.stdout.indexOf("Created acme-platform in")).trimEnd();
    expect(ending.split("\n")).toEqual([
      "Created acme-platform in ./acme-platform, with its first commit on main.",
      "",
      "Next steps (the details are in acme-platform/NEXT-STEPS.md):",
      "  1. Run the checks:                   cd acme-platform && pnpm check",
      "  2. Put it on GitHub, protect main:   pnpm github:setup",
      "  3. Fill in the IDs left for later:   platform/config/environments.ts (prod)",
      "  4. Set up AWS, once, from a laptop:  see NEXT-STEPS.md",
      "  5. Add a domain and a project:       pnpm new domain <name>",
    ]);
    // The commands that used to be printed are in NEXT-STEPS.md now.
    expect(s.stdout).not.toContain("gh api --method POST");
  });

  it("puts a command on its own line when it doesn't fit beside its step", () => {
    const answers: LaunchwayAnswers = {
      name: "a-rather-long-repository-name-for-a-platform",
      region: "us-east-1",
      github: { owner: "acme", repo: "a-rather-long-repository-name-for-a-platform" },
      devops: { alertEmail: "aws-devops@example.net" },
      environments: [
        { name: "staging", account: "234567890123", alertEmail: "aws-staging@example.net" },
        { name: "prod", alertEmail: "aws-prod@example.net" },
      ],
      codeowners: ["@acme/platform"],
    };
    const lines = nextSteps(
      answers,
      "/work/a-rather-long-repository-name-for-a-platform",
      "/work",
      {
        committed: true,
        message: "Initial commit",
      },
    );
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(80);
    expect(lines).toContain("  1. Run the checks:");
    expect(lines).toContain("       cd a-rather-long-repository-name-for-a-platform && pnpm check");
    expect(lines).toContain("  3. Fill in the IDs left for later:");
    expect(lines).toContain("       platform/config/environments.ts (devops, prod)");
  });

  it("with --verbose, also prints NEXT-STEPS.md", async () => {
    const cwd = tempDir();
    const s = await session([...ALL_FLAGS, "--yes", "--verbose"], {
      cwd,
      reply: (line) => {
        if (line.startsWith("pnpm exec nx g")) {
          writeFileSync(
            path.join(cwd, "acme-platform", "NEXT-STEPS.md"),
            "# Next steps\n\nAll of them.\n",
          );
        }
        return world({})(line);
      },
    });
    expect(s.code).toBe(0);
    expect(s.stdout).toContain("NEXT-STEPS.md:\n\n# Next steps\n\nAll of them.\n");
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
    // How to commit is the first step.
    const help = s.stdout.slice(s.stdout.indexOf("(not committed yet)."));
    expect(help).toContain("  1. Make the first commit, once git knows who you are:\n");
    expect(help).toContain('       git config --global user.email "you@example.com"\n');
    expect(help).toContain(
      `       cd acme-platform\n       git add -A && git commit -m "Initial commit from create-launchway ${VERSION}"\n  2. Run the checks:`,
    );
    expect(help).toContain("  6. Add a domain and a project:");
    const ending = help.trimEnd().split("\n");
    expect(ending.length).toBeLessThanOrEqual(15);
    for (const line of ending) expect(line.length).toBeLessThanOrEqual(80);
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
    expect(s.stdout).toContain("\nNext steps (the details are in acme-platform/NEXT-STEPS.md):\n");
  });
});
