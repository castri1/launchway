import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

// The bin runs when imported, so it is only spawned here.
const BIN = path.join(import.meta.dirname, "launchway.ts");
const USAGE = /^Usage: launchway <command> \[options\]\n/;
const NEW_USAGE = /^Usage:\n {2}pnpm new domain <domain>/;
const UPDATE_HELP = /^Usage: launchway update /;
const GITHUB_HELP = /^Usage: pnpm github:setup /;
// Outside any repository: if help ever ran a command, it would fail instead of changing files.
const OUTSIDE = mkdtempSync(path.join(tmpdir(), "launchway-help-"));
afterAll(() => rmSync(OUTSIDE, { recursive: true, force: true }));

function run(...args: string[]) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: OUTSIDE,
    encoding: "utf8",
    env: { PATH: process.env.PATH },
  });
}

describe("launchway --help", () => {
  it.each([
    [["--help"], USAGE],
    [["-h"], USAGE],
    [["help"], USAGE],
    [["unknown", "--help"], USAGE],
    [["new", "--help"], NEW_USAGE],
    [["new", "--dry-run", "-h"], NEW_USAGE],
    [["new", "migration", "--help"], NEW_USAGE],
    [["update", "--help"], UPDATE_HELP],
    [["update", "--to", "-h"], UPDATE_HELP],
    [["update", "--no-such-option", "--help"], UPDATE_HELP],
    [["github", "--help"], GITHUB_HELP],
    [["github", "setup", "-h"], GITHUB_HELP],
    [["github", "setup", "--yes", "--help"], GITHUB_HELP],
  ] as const)("%j prints a help, exits 0 and runs nothing, outside a repository", (args, help) => {
    const result = run(...args);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(help);
  });

  // No terminal in the tests: refused before it looks for a repository or calls gh.
  it("github setup without a terminal, --yes or --dry-run refuses with exit code 2", () => {
    const result = run("github", "setup");
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Pass --yes to run every step without asking, or --dry-run");
  });

  it("without arguments prints the usage as an error", () => {
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(USAGE);
  });
});
