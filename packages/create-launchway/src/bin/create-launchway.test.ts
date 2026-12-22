import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

// The bin runs when imported, so it is only spawned here.
const BIN = path.join(import.meta.dirname, "create-launchway.ts");
const USAGE = /^Usage: create-launchway <name> \[options\]\n/;
// Outside any repository and with no AWS config: if help ever ran a command, it would fail
// instead of doing anything.
const OUTSIDE = mkdtempSync(path.join(tmpdir(), "create-launchway-help-"));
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

describe("create-launchway --help", () => {
  it.each([
    ["--help"],
    ["-h"],
    ["acme", "--help"],
    ["acme", "--github", "acme/acme", "--yes", "-h"],
    ["acme", "--no-such-flag", "--help"],
    ["acme", "--github", "-h"],
    ["one", "two", "--help"],
  ] as const)("%j prints the usage, exits 0 and runs nothing", (...args) => {
    const result = run(...args);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(USAGE);
  });

  it("leaves --help after -- alone", () => {
    const result = run("--", "--help");
    expect(result.stdout).not.toMatch(USAGE);
  });
});
