/** Fakes for the tests: a runner that records commands, and a prompter with set answers. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll } from "vitest";
import type { CommandRunner, Prompter, RunOptions, RunResult } from "./runner.ts";

export const FIXTURES = path.join(import.meta.dirname, "..", "fixtures");

/** One line per command or question, in order, such as `aws sts get-caller-identity …` or `confirm: …`. */
export type Events = string[];

export type Reply = Partial<RunResult> | undefined;

/**
 * A runner that answers from `reply` (by the command line joined with spaces) and records every
 * command in `events`. Unanswered commands succeed with no output.
 */
export function fakeRunner(
  events: Events,
  reply: (line: string, options: RunOptions) => Reply = () => undefined,
): CommandRunner & { calls: { line: string; options: RunOptions }[] } {
  const calls: { line: string; options: RunOptions }[] = [];
  return {
    calls,
    async run(command, args, options = {}) {
      const line = [command, ...args].join(" ");
      calls.push({ line, options });
      events.push(line);
      const answer = reply(line, options) ?? {};
      return { status: 0, stdout: "", stderr: "", ...answer };
    },
  };
}

export function fakePrompter(
  events: Events,
  answers: { confirm?: boolean; choose?: string; ask?: string } = {},
): Prompter {
  return {
    async ask(question) {
      events.push(`ask: ${question}`);
      return answers.ask ?? "";
    },
    async confirm(question) {
      events.push(`confirm: ${question}`);
      return answers.confirm ?? true;
    },
    async choose(question, options) {
      events.push(`choose: ${options.join(", ")}`);
      if (answers.choose === undefined) throw new Error(`unexpected question: ${question}`);
      return answers.choose;
    },
  };
}

/** The JSON `aws sts get-caller-identity` prints. */
export function identity(account: string): Reply {
  return {
    stdout: JSON.stringify({
      UserId: "AROAEXAMPLE:person",
      Account: account,
      Arn: `arn:aws:sts::${account}:assumed-role/AdministratorAccess/person`,
    }),
  };
}

export const EXPIRED: Reply = {
  status: 255,
  stderr: "\nError when retrieving token from sso: Token has expired and refresh failed\n",
};

/** The folders `tempChoices()` made in this test file, removed after it. */
const temporary: string[] = [];
afterAll(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A path for the saved profile choices, in a new temporary folder removed after the test file. */
export function tempChoices(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "launchway-profiles-"));
  temporary.push(dir);
  return path.join(dir, ".launchway", "profiles.local.json");
}
