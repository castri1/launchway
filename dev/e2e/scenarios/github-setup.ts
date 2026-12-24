/**
 * (c2) In the repository `create` made: `NEXT-STEPS.md` and the `github:setup` script are there,
 * and `pnpm github:setup --dry-run` runs its three steps against a fake `gh` (a small script
 * first on PATH, which answers that the repository doesn't exist yet and records every call),
 * makes only read-only calls and changes no file. Without a terminal, `--yes` or `--dry-run`, it
 * refuses. No call reaches GitHub.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { assert, type Scenario } from "../lib.ts";
import { createdRepo, readJson } from "./common.ts";

/** The GitHub repository the `create` scenario names (createFlags). */
const REPOSITORY = "example-org/e2e-repo";

/**
 * The end of create-launchway's output, from its last line saying what it created: at most 15
 * lines of at most 80 columns, pointing to NEXT-STEPS.md.
 */
export function assertShortEnding(output: string): void {
  const lines = output.trimEnd().split("\n");
  const start = lines.findLastIndex((line) => line.startsWith("Created e2e-repo in "));
  assert(start >= 0, `create-launchway's output has no "Created e2e-repo in" line:\n${output}`);
  const ending = lines.slice(start);
  const shown = ending.join("\n");
  assert(ending.length <= 15, `create-launchway ended with ${ending.length} lines:\n${shown}`);
  const wide = ending.filter((line) => line.length > 80);
  assert(
    wide.length === 0,
    `create-launchway ended with lines over 80 columns:\n${wide.join("\n")}`,
  );
  for (const text of ["NEXT-STEPS.md", "pnpm github:setup", "pnpm check"]) {
    assert(shown.includes(text), `create-launchway's ending doesn't mention ${text}:\n${shown}`);
  }
}

/** A `gh` that knows only what the dry run asks, and says the repository doesn't exist. */
const FAKE_GH = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_GH_LOG"
if [ "$GH_HOST" != "github.com" ]; then
  echo "e2e fake gh: GH_HOST is $GH_HOST, not github.com" >&2; exit 1
fi
case "$*" in
  "--version") echo "gh version 0.0.0 (e2e fake)" ;;
  "auth status --hostname github.com") echo "Logged in to github.com (e2e fake)" ;;
  "repo view ${REPOSITORY} --json "*)
    echo "GraphQL: Could not resolve to a Repository with the name '${REPOSITORY}'. (repository)" >&2
    exit 1 ;;
  *) echo "e2e fake gh: unexpected call: $*" >&2; exit 1 ;;
esac
`;

export const githubSetup: Scenario = {
  name: "github-setup",
  description: "NEXT-STEPS.md, and `pnpm github:setup --dry-run` with a fake gh",
  needs: ["create-launchway", "preset"],
  after: ["create"],
  async run(ctx) {
    const repo = createdRepo(ctx);
    const steps = path.join(repo, "NEXT-STEPS.md");
    assert(existsSync(steps), "the created repository has no NEXT-STEPS.md.");
    const text = readFileSync(steps, "utf8");
    for (const expected of [
      "pnpm github:setup",
      `gh repo create ${REPOSITORY} --private --source . --push`,
      `gh api --method POST repos/${REPOSITORY}/rulesets --input - <<'EOF'`,
      "pnpm account:bootstrap devops",
    ]) {
      assert(text.includes(expected), `NEXT-STEPS.md doesn't contain ${expected}.`);
    }
    const tracked = await ctx.run("git", ["ls-files", "NEXT-STEPS.md"], { cwd: repo });
    assert(tracked.trim() === "NEXT-STEPS.md", "NEXT-STEPS.md is not in the first commit.");
    const scripts = readJson<{ scripts: Record<string, string> }>(
      path.join(repo, "package.json"),
    ).scripts;
    assert(
      scripts["github:setup"] === "launchway github setup",
      `package.json's github:setup script is ${JSON.stringify(scripts["github:setup"])}.`,
    );

    const bin = path.join(ctx.dir, "fake-bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(path.join(bin, "gh"), FAKE_GH);
    chmodSync(path.join(bin, "gh"), 0o755);
    const log = path.join(ctx.dir, "gh-calls.log");
    writeFileSync(log, "");
    // A GH_HOST for another GitHub: github:setup must still talk to github.com only.
    const env = {
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
      FAKE_GH_LOG: log,
      GH_HOST: "ghe.example.com",
    };

    ctx.step("pnpm github:setup without a terminal refuses");
    await ctx.runFailing(
      "Pass --yes to run every step without asking, or --dry-run",
      "pnpm",
      ["github:setup"],
      { cwd: repo, env },
    );

    ctx.step("pnpm github:setup --dry-run, with a fake gh");
    const before = await ctx.run("git", ["status", "--porcelain"], { cwd: repo });
    const output = await ctx.run("pnpm", ["github:setup", "--dry-run"], { cwd: repo, env });
    // Prose wraps at 80 columns: compare with its line breaks as spaces.
    const flat = output.replace(/\s+/g, " ");
    for (const expected of [
      "1. Create the repository on GitHub and push",
      "2. Trust the repository's numeric IDs, if GitHub needs them",
      "3. Protect main",
      `gh repo create ${REPOSITORY} --private --source . --push`,
      "This pushes main's one commit",
      "Dry run: nothing was changed.",
    ]) {
      assert(
        flat.includes(expected),
        `github:setup --dry-run didn't print ${expected}:\n${output}`,
      );
    }
    const calls = readFileSync(log, "utf8").trim().split("\n");
    const writes = calls.filter((call) => /^(repo create|api --method)/.test(call));
    assert(writes.length === 0, `github:setup --dry-run changed GitHub:\n${writes.join("\n")}`);
    const after = await ctx.run("git", ["status", "--porcelain"], { cwd: repo });
    assert(after === before, `github:setup --dry-run changed files:\n${after}`);
  },
};
