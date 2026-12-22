import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

// The bin runs when imported, so it is only spawned here.
const BIN = path.join(import.meta.dirname, "launchway-check.ts");
const USAGE = /^Usage: launchway-check <check> \[options\]\n/;
// Outside any repository and with no AWS config: if help ever ran a command, it would fail
// instead of doing anything.
const OUTSIDE = mkdtempSync(path.join(tmpdir(), "launchway-check-help-"));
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

describe("launchway-check --help", () => {
  it.each([
    ["--help"],
    ["-h"],
    ["help"],
    ["boundaries", "--help"],
    ["contracts", "--base", "main", "-h"],
    ["contracts", "--base", "--help"],
    ["templates", "--help"],
    ["unknown", "--help"],
  ] as const)("%j prints the usage, exits 0 and runs nothing", (...args) => {
    const result = run(...args);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(USAGE);
  });

  it("without arguments prints the usage as an error", () => {
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(USAGE);
  });
});
