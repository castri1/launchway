/**
 * `create-launchway <name> [options]`: the whole command, with everything it touches passed in
 * (streams, the command runner, folders, the environment), so tests run it with fakes. The bin
 * (`bin/create-launchway.ts`) calls `run()` with the real ones.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { awsConfigPath, type CommandRunner, processRunner } from "@launchway/platform-shared";
import { parseFlags, USAGE, UsageError } from "./args.ts";
import {
  type AnswersFile,
  CheckFailed,
  collect,
  MissingAnswers,
  readAnswersFile,
  targetProblem,
} from "./collect.ts";
import { CreateFailed, describePlan, executePlan, nextSteps, planCreate } from "./create.ts";
import { InputEnded, linePrompt, type Prompt } from "./prompt.ts";
import { costLines, summaryLines } from "./summary.ts";
import { ownVersion } from "./versions.ts";

export interface CliDeps {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly home: string;
  readonly stdin: Readable;
  readonly stdout: Writable;
  readonly stderr: Writable;
  /** Whether there is a terminal to ask on. */
  readonly interactive: boolean;
  /** Runs aws, gh, git and pnpm. */
  readonly runner: CommandRunner;
  /** The folder for the temporary answers file. */
  readonly tmpdir: string;
}

/** The real terminal, programs and folders. */
export function processDeps(): CliDeps {
  const cwd = process.cwd();
  return {
    cwd,
    env: process.env,
    home: homedir(),
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
    interactive: process.stdin.isTTY === true && process.stdout.isTTY === true,
    runner: processRunner(cwd),
    tmpdir: tmpdir(),
  };
}

/** Runs the command; returns the exit code: 0 done, 1 failed or declined, 2 missing or wrong input. */
export async function run(argv: readonly string[], deps: CliDeps): Promise<number> {
  const write = (stream: Writable, text: string) => stream.write(`${text}\n`);
  // `--help` or `-h` anywhere before `--` shows the usage, even beside a wrong flag or as a
  // flag's value (`--github -h`).
  const end = argv.indexOf("--");
  if ((end === -1 ? argv : argv.slice(0, end)).some((arg) => arg === "--help" || arg === "-h")) {
    write(deps.stdout, USAGE);
    return 0;
  }
  let flags: ReturnType<typeof parseFlags>;
  try {
    flags = parseFlags(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    write(deps.stderr, `create-launchway: ${error.message}`);
    return 2;
  }
  if (flags.help) {
    write(deps.stdout, USAGE);
    return 0;
  }
  if (flags.version) {
    write(deps.stdout, ownVersion());
    return 0;
  }

  // With --print-answers, stdout carries only the JSON: everything else goes to stderr.
  const out = flags.printAnswers ? deps.stderr : deps.stdout;
  const log = (line: string) => write(out, line);
  const prompt: Prompt | undefined = deps.interactive ? linePrompt(deps.stdin, out) : undefined;
  try {
    const file =
      flags.answers === undefined
        ? undefined
        : readAnswersFile(path.resolve(deps.cwd, flags.answers));
    const configPath = awsConfigPath(deps.env, deps.home);
    const { answers, profiles } = await collect({
      flags,
      ...(file === undefined ? {} : { file }),
      ...(prompt === undefined ? {} : { prompt }),
      runner: deps.runner,
      awsConfigPath: configPath,
      ...(existsSync(configPath) ? { awsConfigText: readFileSync(configPath, "utf8") } : {}),
      log,
      checkTarget: (name) => targetProblem(path.resolve(deps.cwd, name)),
      needsConfirmation: !flags.dryRun && !flags.printAnswers,
    });

    if (flags.printAnswers) {
      const printed: AnswersFile = {
        ...answers,
        ...(Object.keys(profiles).length === 0 ? {} : { profiles }),
      };
      write(deps.stdout, JSON.stringify(printed, null, 2));
      return 0;
    }

    const target = path.resolve(deps.cwd, answers.name);
    const version = ownVersion();
    const plan = planCreate(answers, profiles, target, version);
    log("");
    for (const line of costLines(answers)) log(line);
    log("");
    for (const line of summaryLines(answers, profiles, target)) log(line);
    log("");

    if (flags.dryRun) {
      for (const line of describePlan(plan, deps.env)) log(line);
      return 0;
    }
    const problem = targetProblem(target);
    if (problem !== undefined) throw new CheckFailed(problem);
    if (!flags.yes) {
      const go =
        prompt !== undefined &&
        (await prompt.confirm(`Create ${answers.name} in ${target}?`, true));
      if (!go) {
        log("Stopped. Nothing was created.");
        return 1;
      }
    }
    prompt?.close();

    log(`Creating ${answers.name} in ${target} with create-launchway ${version}…`);
    const result = await executePlan(plan, { runner: deps.runner, tmpdir: deps.tmpdir, log });
    log("");
    log(
      result.committed
        ? `Created ${target}, with its first commit on main.`
        : `Created ${target} (not committed yet; see above).`,
    );
    log("");
    for (const line of nextSteps(answers, target, deps.cwd)) log(line);
    return 0;
  } catch (error) {
    if (error instanceof MissingAnswers) {
      write(deps.stderr, error.message);
      return 2;
    }
    if (error instanceof UsageError) {
      write(deps.stderr, `create-launchway: ${error.message}`);
      return 2;
    }
    if (
      error instanceof CheckFailed ||
      error instanceof CreateFailed ||
      error instanceof InputEnded
    ) {
      write(deps.stderr, `create-launchway: ${error.message}`);
      return 1;
    }
    throw error;
  } finally {
    prompt?.close();
  }
}
