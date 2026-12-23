/** The tests' harness: `run()` with a fake terminal, a fake AWS config and a fake runner. */
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { type Events, fakeRunner, type Reply } from "@launchway/platform-shared/testing";
import { afterAll } from "vitest";
import { type CliDeps, run, type Terminal } from "./cli.ts";
import { Cancelled, type Option, type Prompt } from "./prompt.ts";
import { clackUi } from "./ui.ts";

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
  /** What was written, without colors. */
  readonly stdout: string;
  readonly stderr: string;
  /** Every choice offered, in order: the question and each option's label (and hint). */
  readonly choices: { message: string; options: string[] }[];
  /** Every text question, in order, with its placeholder and default. */
  readonly texts: { message: string; placeholder?: string; default?: string }[];
  /** Every command the fake runner got, in order. */
  readonly events: Events;
  readonly calls: { line: string; options: { cwd?: string; capture?: boolean } }[];
  readonly cwd: string;
  readonly tmp: string;
}

export interface SessionOptions {
  /**
   * The answers typed on the fake terminal, one per question; when given, the session is
   * interactive. See `scripted`.
   */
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
  const choices: Session["choices"] = [];
  const texts: Session["texts"] = [];
  const deps: CliDeps = {
    cwd,
    env: { AWS_CONFIG_FILE: AWS_CONFIG, ...options.env },
    home: "/nonexistent-home",
    stdin: Readable.from([]),
    stdout,
    stderr,
    interactive: options.typed !== undefined,
    ...(options.typed === undefined ? {} : { terminal: scripted(options.typed, choices, texts) }),
    runner,
    tmpdir: tmp,
  };
  const code = await run(argv, deps);
  return {
    code,
    stdout: stripVTControlCharacters(stdout.text),
    stderr: stripVTControlCharacters(stderr.text),
    choices,
    texts,
    events,
    calls: runner.calls,
    cwd,
    tmp,
  };
}

/**
 * `text` as one line: the guide bar ("│  ") at the start of lines and the line breaks of wrapped
 * text removed, spaces collapsed. To find a sentence however the terminal's width wrapped it.
 */
export function flat(text: string): string {
  return text
    .split("\n")
    .map((line) => line.replace(/^[│|] {0,2}/, "").trim())
    .join(" ")
    .replace(/\s+/g, " ");
}

/** The script ran out of answers: a test's mistake, not create-launchway's. */
export class ScriptEnded extends Error {}

/** Typed for Ctrl+C in a script. */
export const CTRL_C = "^C";

/**
 * A terminal that answers from `typed`, one entry per question, with clack's real output (the
 * frame, messages, boxes) around it. Each question and its answer are written as
 * `<question> > <answer>`, so the output reads like the session; a problem with an answer is
 * written below it and the next entry answers again.
 * - text: what is typed; "" takes the default.
 * - confirm: "y", "n", or "" for the default.
 * - select: the start of one option's label (`acme-devops`, `Later`, `Enter`); "" takes the
 *   highlighted one. The options offered are recorded in `choices`.
 * - multiselect: the labels of the options to check, separated by commas; "" takes the initial
 *   ones (none by default). Recorded in `choices` too.
 * - `CTRL_C` stops, as Ctrl+C does.
 */
export function scripted(
  typed: readonly string[],
  choices: Session["choices"],
  texts: Session["texts"] = [],
): NonNullable<CliDeps["terminal"]> {
  return (out, err, verbose): Terminal => {
    const queue = [...typed];
    const next = (message: string): string => {
      const answer = queue.shift();
      if (answer === undefined) throw new ScriptEnded(`no answer left for: ${message}`);
      if (answer === CTRL_C) throw new Cancelled();
      out.write(`${message} > ${answer}\n`);
      return answer;
    };
    const problem = (text: string) => out.write(`  ${text}\n`);
    const prompt: Prompt = {
      async text(message, options = {}) {
        texts.push({
          message,
          ...(options.placeholder === undefined ? {} : { placeholder: options.placeholder }),
          ...(options.default === undefined ? {} : { default: options.default }),
        });
        for (;;) {
          const answer = next(message).trim() || (options.default ?? "");
          const wrong = options.check?.(answer) ?? (answer === "" ? "Type an answer." : undefined);
          if (wrong === undefined) return answer;
          problem(wrong);
        }
      },
      async confirm(message, defaultYes) {
        for (;;) {
          const answer = next(message).toLowerCase();
          if (answer === "") return defaultYes;
          if (answer === "y" || answer === "yes") return true;
          if (answer === "n" || answer === "no") return false;
          problem("Type y or n.");
        }
      },
      async select<T>(message: string, options: readonly Option<T>[], initial?: T) {
        choices.push({
          message,
          options: options.map((o) => (o.hint === undefined ? o.label : `${o.label} (${o.hint})`)),
        });
        for (;;) {
          const answer = next(message);
          if (answer === "") return initial ?? (options[0] as Option<T>).value;
          const starting = options.filter((o) => o.label.startsWith(answer));
          const exact = starting.filter((o) => o.label.split(/\s+/)[0] === answer);
          const picked = starting.length === 1 ? starting : exact;
          if (picked.length === 1) return (picked[0] as Option<T>).value;
          problem(
            `"${answer}" doesn't name one option of: ${options.map((o) => o.label).join(" | ")}`,
          );
        }
      },
      async multiselect<T>(message: string, options: readonly Option<T>[], initial?: readonly T[]) {
        choices.push({
          message,
          options: options.map((o) => (o.hint === undefined ? o.label : `${o.label} (${o.hint})`)),
        });
        for (;;) {
          const answer = next(message).trim();
          if (answer === "") return [...(initial ?? [])];
          const labels = answer.split(",").map((label) => label.trim());
          const unknown = labels.filter((label) => !options.some((o) => o.label === label));
          if (unknown.length === 0) {
            return options.filter((o) => labels.includes(o.label)).map((o) => o.value);
          }
          problem(
            `"${unknown.join(", ")}" doesn't name options of: ${options.map((o) => o.label).join(" | ")}`,
          );
        }
      },
    };
    return { prompt, ui: clackUi(out, err, verbose) };
  };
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
