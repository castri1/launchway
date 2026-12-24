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
import {
  CreateFailed,
  dryRunFiles,
  dryRunLines,
  executePlan,
  NEXT_STEPS_FILE,
  nextSteps,
  planCreate,
} from "./create.ts";
import { Cancelled, clackPrompt, type Prompt } from "./prompt.ts";
import { COSTS_TITLE, costLines, SUMMARY_TITLE, shownPath, summaryLines } from "./summary.ts";
import { bold, clackUi, dim, plainUi, type Ui } from "./ui.ts";
import { ownVersion } from "./versions.ts";

/** The questions and the output on a terminal. */
export interface Terminal {
  readonly prompt: Prompt;
  readonly ui: Ui;
}

export interface CliDeps {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly home: string;
  readonly stdin: Readable;
  readonly stdout: Writable;
  readonly stderr: Writable;
  /** Whether there is a terminal to ask on: stdin and stdout are both terminals. */
  readonly interactive: boolean;
  /**
   * The terminal's questions and output, drawn on `out` (stdout, or stderr with
   * --print-answers). Default: @clack/prompts on stdin. Tests pass scripted answers.
   */
  readonly terminal?: (out: Writable, err: Writable, verbose: boolean) => Terminal;
  /** Runs aws, gh, git and pnpm. */
  readonly runner: CommandRunner;
  /** The folder for the temporary answers file and the log. */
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

/** The exit code of a run stopped with Ctrl+C (128 + SIGINT), as shells report it. */
export const INTERRUPTED = 130;

/**
 * Runs the command; returns the exit code: 0 done, 1 failed or declined, 2 missing or wrong
 * input, 130 stopped with Ctrl+C.
 */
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
  const version = ownVersion();
  if (flags.version) {
    write(deps.stdout, version);
    return 0;
  }

  // With --print-answers, stdout carries only the JSON: everything else goes to stderr.
  const out = flags.printAnswers ? deps.stderr : deps.stdout;
  const terminal = deps.interactive
    ? (deps.terminal ?? defaultTerminal(deps.stdin))(out, deps.stderr, flags.verbose)
    : undefined;
  const ui = terminal?.ui ?? plainUi(out, deps.stderr, flags.verbose);
  const prompt = terminal?.prompt;
  ui.intro(`${bold("create-launchway")} ${dim(version)}`);
  try {
    const file =
      flags.answers === undefined
        ? undefined
        : readAnswersFile(path.resolve(deps.cwd, flags.answers));
    const configPath = awsConfigPath(deps.env, deps.home);
    const { answers, profiles, productionDefaulted } = await collect({
      flags,
      ...(file === undefined ? {} : { file }),
      ...(prompt === undefined ? {} : { prompt }),
      runner: deps.runner,
      awsConfigPath: configPath,
      ...(existsSync(configPath) ? { awsConfigText: readFileSync(configPath, "utf8") } : {}),
      home: deps.home,
      ui,
      checkTarget: (name) => targetProblem(path.resolve(deps.cwd, name)),
      needsConfirmation: !flags.dryRun && !flags.printAnswers,
    });

    if (flags.printAnswers) {
      const printed: AnswersFile = {
        ...answers,
        ...(Object.keys(profiles).length === 0 ? {} : { profiles }),
      };
      write(deps.stdout, JSON.stringify(printed, null, 2));
      if (ui.terminal) ui.outro("Printed the answers. Replay them with --answers <file>.");
      return 0;
    }

    const target = path.resolve(deps.cwd, answers.name);
    const where = shownPath(target, deps.cwd);
    const plan = planCreate(answers, profiles, target, version);
    ui.note(
      summaryLines(answers, profiles, target, deps.cwd, { productionDefaulted }),
      SUMMARY_TITLE,
    );
    ui.note(costLines(answers, flags.verbose), COSTS_TITLE);

    if (flags.dryRun) {
      ui.note(dryRunLines(plan, deps.env, deps.cwd), "What it would do");
      if (flags.verbose)
        ui.note(dryRunFiles(plan, deps.cwd), "The files written outside the preset");
      ui.outro(
        flags.verbose
          ? "Dry run finished: nothing was written."
          : "Dry run finished: nothing was written. --verbose also shows the files and the preset's answers.",
      );
      return 0;
    }
    const problem = targetProblem(target);
    if (problem !== undefined) throw new CheckFailed(problem);
    if (!flags.yes) {
      const go =
        prompt !== undefined && (await prompt.confirm(`Create ${answers.name} in ${where}?`, true));
      if (!go) {
        ui.stop("Stopped. Nothing was created.");
        return 1;
      }
    }

    if (!ui.terminal)
      ui.step(`Creating ${answers.name} in ${where} with create-launchway ${version}…`);
    const nextStepsFile = path.join(target, NEXT_STEPS_FILE);
    const result = await executePlan(plan, {
      runner: deps.runner,
      tmpdir: deps.tmpdir,
      ui,
      cwd: deps.cwd,
    });
    ui.outro(
      result.committed
        ? `Created ${answers.name} in ${where}, with its first commit on main.`
        : `Created ${answers.name} in ${where} (not committed yet).`,
      [
        // clack's outro ends with an empty line; plain output needs one.
        ...(ui.terminal ? [] : [""]),
        ...nextSteps(answers, target, deps.cwd, {
          committed: result.committed,
          message: plan.commitMessage,
        }),
        // Every step in full, as the repository's NEXT-STEPS.md has them.
        ...(flags.verbose && existsSync(nextStepsFile)
          ? [
              "",
              `${NEXT_STEPS_FILE}:`,
              "",
              ...readFileSync(nextStepsFile, "utf8").trimEnd().split("\n"),
            ]
          : []),
      ],
    );
    return 0;
  } catch (error) {
    if (error instanceof Cancelled) {
      ui.stop(error.message);
      return INTERRUPTED;
    }
    if (error instanceof MissingAnswers) {
      write(deps.stderr, error.message);
      return 2;
    }
    const code =
      error instanceof UsageError
        ? 2
        : error instanceof CheckFailed || error instanceof CreateFailed
          ? 1
          : undefined;
    if (code === undefined) throw error;
    ui.error((error as Error).message);
    if (ui.terminal)
      ui.stop(
        code === 1 && error instanceof CreateFailed ? "Stopped." : "Stopped. Nothing was created.",
      );
    return code;
  }
}

/** clack on `input`, drawn on `out`. */
function defaultTerminal(input: Readable) {
  return (out: Writable, err: Writable, verbose: boolean): Terminal => ({
    prompt: clackPrompt(input, out),
    ui: clackUi(out, err, verbose),
  });
}
