import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

// The bin runs when imported, so it is only spawned here.
const BIN = path.join(import.meta.dirname, "launchway-release.ts");
const USAGE = /^Usage: launchway-release <command> \[options\]\n[\s\S]*ci plan\|start/;
const APPROVE_HELP = /^Usage: pnpm release:approve /;
const COMPUTE_HELP = /^Usage: pnpm release:compute /;
// Outside any repository and with no AWS config: if help ever ran a command, it would fail
// before reaching AWS.
const OUTSIDE = mkdtempSync(path.join(tmpdir(), "launchway-release-help-"));
afterAll(() => rmSync(OUTSIDE, { recursive: true, force: true }));

function run(...args: string[]) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: OUTSIDE,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      AWS_CONFIG_FILE: path.join(OUTSIDE, "no-aws-config"),
      AWS_SHARED_CREDENTIALS_FILE: path.join(OUTSIDE, "no-aws-credentials"),
    },
  });
}

describe("launchway-release --help", () => {
  it.each([
    [["--help"], USAGE],
    [["-h"], USAGE],
    [["status", "--help"], USAGE],
    [["status", "abc123", "--json", "-h"], USAGE],
    [["affected", "--base", "HEAD", "--help"], USAGE],
    [["ci", "plan", "--help"], USAGE],
    [["unknown", "--help"], USAGE],
    [["approve", "--help"], APPROVE_HELP],
    [["approve", "abc123", "--env", "prod", "-h"], APPROVE_HELP],
    // The value of --reject: still help, and nothing is rejected.
    [["approve", "--reject", "-h"], APPROVE_HELP],
    [["approve", "--no-such-option", "--help"], APPROVE_HELP],
    [["compute", "--days", "7", "--help"], COMPUTE_HELP],
  ] as const)("%j prints a help, exits 0 and runs nothing", (args, help) => {
    const result = run(...args);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(help);
  });

  it("without arguments prints the usage as an error", () => {
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(USAGE);
  });
});
