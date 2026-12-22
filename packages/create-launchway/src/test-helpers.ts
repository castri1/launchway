/** The tests' harness: `run()` with a fake terminal, a fake AWS config and a fake runner. */
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { type Events, fakeRunner, type Reply } from "@launchway/platform-shared/testing";
import { afterAll } from "vitest";
import { type CliDeps, run } from "./cli.ts";

export const FIXTURES = path.join(import.meta.dirname, "..", "fixtures");
export const AWS_CONFIG = path.join(FIXTURES, "aws.config");

/** Collects what is written to it. */
class Capture extends Writable {
  text = "";
  override _write(chunk: unknown, _encoding: BufferEncoding, done: () => void) {
    this.text += String(chunk);
    done();
  }
}

export interface Session {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  /** Every command the fake runner got, in order. */
  readonly events: Events;
  readonly calls: { line: string; options: { cwd?: string; capture?: boolean } }[];
  readonly cwd: string;
  readonly tmp: string;
}

export interface SessionOptions {
  /** Lines typed on the fake terminal; when given, the session is interactive. */
  readonly typed?: readonly string[];
  readonly reply?: (line: string) => Reply;
  readonly env?: NodeJS.ProcessEnv;
  /** The folder create-launchway runs in; a new empty one by default. */
  readonly cwd?: string;
  readonly tmp?: string;
}

/** The folders `tempDir()` made in this test file, removed after it. */
const temporary: string[] = [];
afterAll(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A new empty folder in the OS temporary folder, removed after the test file. */
export function tempDir(prefix = "create-launchway-test-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  temporary.push(dir);
  return dir;
}

/** Every path under `dir`, relative, sorted: to show a dry run wrote nothing. */
export function listTree(dir: string): string[] {
  return readdirSync(dir, { recursive: true }).map(String).sort();
}

export async function session(
  argv: readonly string[],
  options: SessionOptions = {},
): Promise<Session> {
  const events: Events = [];
  const runner = fakeRunner(events, (line) => options.reply?.(line));
  const stdout = new Capture();
  const stderr = new Capture();
  const cwd = options.cwd ?? tempDir();
  const tmp = options.tmp ?? tempDir("create-launchway-tmp-");
  const deps: CliDeps = {
    cwd,
    env: { AWS_CONFIG_FILE: AWS_CONFIG, ...options.env },
    home: "/nonexistent-home",
    stdin: Readable.from(
      options.typed === undefined ? [] : options.typed.map((line) => `${line}\n`),
    ),
    stdout,
    stderr,
    interactive: options.typed !== undefined,
    runner,
    tmpdir: tmp,
  };
  const code = await run(argv, deps);
  return { code, stdout: stdout.text, stderr: stderr.text, events, calls: runner.calls, cwd, tmp };
}

/** `aws sts get-caller-identity` for a profile, answered with `account`. */
export function signsInTo(account: string): Reply {
  return {
    stdout: JSON.stringify({
      UserId: "AROAEXAMPLE:person",
      Account: account,
      Arn: `arn:aws:sts::${account}:assumed-role/AdministratorAccess/person`,
    }),
  };
}

/** `gh` not installed. */
export const NO_GH: Reply = { status: 127, stderr: "spawn gh ENOENT" };

/** Flags that answer everything, for the runs without a terminal. */
export const ALL_FLAGS = [
  "acme-platform",
  "--devops-profile",
  "acme-devops",
  "--profile",
  "staging=acme-staging",
  "--account",
  "prod=later",
  "--github",
  "acme/acme-platform",
  "--codeowner",
  "@acme/platform",
  "--alert-email",
  "aws-alerts@example.net",
] as const;
