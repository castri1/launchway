/**
 * Creates the repository: a few root files, Nx and @launchway/nx, then the `@launchway/nx:preset`
 * generator, which writes the whole repository (replacing those root files), installs, locks and
 * formats. The plan is data, so the dry run prints exactly what the real run does. On a terminal
 * each step shows as a spinner and the programs' output goes to a log file; without one it goes
 * straight to the output, as in CI logs.
 */
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { LaunchwayAnswers } from "@launchway/config";
import type { CommandRunner } from "@launchway/platform-shared";
import { CONFIG_FILE, shownPath } from "./summary.ts";
import type { Ui } from "./ui.ts";
import { duration, wrapWords } from "./ui.ts";
import { NX_VERSION, PNPM_VERSION } from "./versions.ts";

/** Stands for the temporary answers file in the planned commands; replaced when they run. */
export const ANSWERS_FILE = "<temporary>/answers.json";

export interface PlannedFile {
  /** Relative to the new repository. */
  readonly path: string;
  readonly content: string;
}

export interface PlannedCommand {
  readonly command: string;
  readonly args: readonly string[];
}

export interface Plan {
  readonly target: string;
  readonly version: string;
  /** Written before Nx is installed; the preset replaces them. */
  readonly rootFiles: readonly PlannedFile[];
  readonly init: PlannedCommand;
  readonly install: PlannedCommand;
  /** The preset; `ANSWERS_FILE` stands for the temporary file. */
  readonly preset: PlannedCommand;
  readonly answersJson: string;
  /** `.launchway/profiles.local.json`, when a profile was chosen for an account with an ID. */
  readonly profilesFile?: PlannedFile;
  readonly commit: readonly PlannedCommand[];
  readonly commitMessage: string;
}

/**
 * The pnpm settings of the new repository until the preset writes its own: the same supply-chain
 * rules as Launchway's repository (packages must be 3 days old, except Launchway's own, released
 * in lockstep), and Nx's install script left off as there.
 */
export function workspaceYaml(): string {
  return [
    "# Written by create-launchway; the @launchway/nx preset replaces this file.",
    "saveExact: true",
    "minimumReleaseAge: 4320 # minutes: 3 days",
    "minimumReleaseAgeStrict: true",
    "minimumReleaseAgeExclude:",
    '  - "@launchway/*"',
    "  - create-launchway",
    "strictDepBuilds: true",
    "allowBuilds:",
    "  nx: false # postinstall only updates the Nx Cloud client; Nx Cloud is not used",
    "",
  ].join("\n");
}

/**
 * The profile choices in the format of `@launchway/platform-shared`'s profile lookup
 * (`readChoices`): account ID → profile name. Accounts left for later have no ID, so no entry.
 */
export function profileChoices(
  answers: LaunchwayAnswers,
  profiles: Readonly<Record<string, string>>,
): Record<string, string> {
  const choices: Record<string, string> = {};
  const accounts: [string, string | undefined][] = [
    ["devops", answers.devops.account],
    ...answers.environments.map((env): [string, string | undefined] => [env.name, env.account]),
  ];
  for (const [slot, account] of accounts) {
    const profile = profiles[slot];
    if (account !== undefined && profile !== undefined) choices[account] = profile;
  }
  return choices;
}

export function planCreate(
  answers: LaunchwayAnswers,
  profiles: Readonly<Record<string, string>>,
  target: string,
  version: string,
): Plan {
  const manifest = {
    name: answers.name,
    private: true,
    packageManager: `pnpm@${PNPM_VERSION}`,
  };
  const choices = profileChoices(answers, profiles);
  const commitMessage = `Initial commit from create-launchway ${version}`;
  return {
    target,
    version,
    rootFiles: [
      { path: "package.json", content: `${JSON.stringify(manifest, null, 2)}\n` },
      { path: "pnpm-workspace.yaml", content: workspaceYaml() },
    ],
    init: { command: "git", args: ["init", "-b", "main"] },
    install: {
      command: "pnpm",
      args: ["add", "-D", `nx@${NX_VERSION}`, `@launchway/nx@${version}`],
    },
    preset: {
      command: "pnpm",
      args: [
        "exec",
        "nx",
        "g",
        "@launchway/nx:preset",
        `--answers=${ANSWERS_FILE}`,
        "--no-interactive",
      ],
    },
    answersJson: `${JSON.stringify(answers, null, 2)}\n`,
    ...(Object.keys(choices).length === 0
      ? {}
      : {
          profilesFile: {
            path: path.join(".launchway", "profiles.local.json"),
            content: `${JSON.stringify(choices, null, 2)}\n`,
          },
        }),
    commit: [
      { command: "git", args: ["add", "-A"] },
      { command: "git", args: ["commit", "-m", commitMessage] },
    ],
    commitMessage,
  };
}

const quote = (arg: string) => (/^[\w@%+=:,./<>-]+$/.test(arg) ? arg : JSON.stringify(arg));
export const commandLine = (command: PlannedCommand) =>
  [command.command, ...command.args].map(quote).join(" ");

/** The dry run: what would be created, and the commands that would run, in order. */
export function dryRunLines(plan: Plan, env: NodeJS.ProcessEnv, cwd: string): string[] {
  const registry = env.npm_config_registry ?? env.NPM_CONFIG_REGISTRY;
  /** A command on lines of at most 72 characters, continued with " \\" (copy works). */
  const shown = (line: string, indent = "       ") => {
    const lines = wrapWords(line, 72 - indent.length - 2);
    return lines.map(
      (part, i) => `${indent}${i === 0 ? "" : "  "}${part}${i < lines.length - 1 ? " \\" : ""}`,
    );
  };
  return [
    "Dry run: nothing was written.",
    `In ${shownPath(plan.target, cwd)}, create-launchway would:`,
    "  1. create the folder and its git repository:",
    ...shown(commandLine(plan.init)),
    "  2. write package.json and pnpm-workspace.yaml",
    `  3. install Nx and @launchway/nx${registry ? ` (from ${registry})` : ""}:`,
    ...shown(commandLine(plan.install)),
    "  4. run the @launchway/nx preset, which writes the whole repository,",
    "     installs, locks and formats (its answers go to a temporary file):",
    ...shown(commandLine(plan.preset)),
    plan.profilesFile === undefined
      ? "  5. save no AWS profiles (none was chosen for an account with an ID)"
      : `  5. save the chosen AWS profiles in ${plan.profilesFile.path}`,
    ...(plan.profilesFile === undefined ? [] : ["     (git ignores it)"]),
    "  6. make the first commit on main, if git knows who you are:",
    ...plan.commit.flatMap((command) => shown(commandLine(command))),
  ];
}

/** The files written outside the preset and the preset's answers: the dry run with --verbose. */
export function dryRunFiles(plan: Plan, cwd: string): string[] {
  const file = (planned: PlannedFile) => [
    `${shownPath(path.join(plan.target, planned.path), cwd)}:`,
    ...planned.content
      .trimEnd()
      .split("\n")
      .map((line) => `    ${line}`),
  ];
  return [
    ...plan.rootFiles.flatMap(file),
    ...(plan.profilesFile === undefined ? [] : file(plan.profilesFile)),
    "The answers the preset gets:",
    ...plan.answersJson
      .trimEnd()
      .split("\n")
      .map((line) => `    ${line}`),
  ];
}

export class CreateFailed extends Error {}

export interface CreateDeps {
  readonly runner: CommandRunner;
  /** The folder for the temporary answers file and the log (the OS temp folder). */
  readonly tmpdir: string;
  readonly ui: Ui;
  /** The folder create-launchway runs in, to show paths from. */
  readonly cwd: string;
}

export interface CreateResult {
  /** Whether the first commit was made; false when git has no identity (the next steps say how). */
  readonly committed: boolean;
}

/** The last lines of a program's output, for a failure. */
const tail = (text: string, lines = 20) => text.trimEnd().split("\n").slice(-lines).join("\n");

/**
 * Runs the plan's commands. On a terminal (`ui.terminal`) their output goes to a log file, kept
 * when a command fails; without one it goes straight to the output.
 */
function commands(plan: Plan, deps: CreateDeps) {
  const capture = deps.ui.terminal;
  let log: string | undefined;
  const logFile = () => {
    log ??= path.join(mkdtempSync(path.join(deps.tmpdir, "create-launchway-log-")), "create.log");
    return log;
  };
  return {
    async run(command: PlannedCommand, fix: string): Promise<void> {
      const line = commandLine(command);
      if (capture) deps.ui.detail(`$ ${line}`);
      else deps.ui.step(`$ ${line}`);
      const result = await deps.runner.run(command.command, command.args, {
        cwd: plan.target,
        ...(capture ? { capture: true } : {}),
      });
      const output = `${result.stdout}${result.stderr}`;
      if (capture)
        appendFileSync(logFile(), `$ ${line}\n${output}${output.endsWith("\n") ? "" : "\n"}`);
      if (result.status !== 0) {
        const shown = capture ? tail(output) : result.stderr.trim();
        throw new CreateFailed(
          [
            `\`${line}\` failed in ${shownPath(plan.target, deps.cwd)} (exit code ${result.status}).`,
            ...(shown === "" ? [] : [shown]),
            ...(capture ? [`Full log: ${logFile()}`] : []),
            `Fix: ${fix}`,
          ].join("\n"),
        );
      }
    },
    /** Removes the log after a success. */
    clean() {
      if (log !== undefined) rmSync(path.dirname(log), { recursive: true, force: true });
    },
  };
}

/** Runs one step under a spinner (or with a line before and after it, without a terminal). */
async function step<T>(
  ui: Ui,
  running: string,
  done: string,
  work: () => Promise<T>,
  options: { timer?: boolean; failed?: string } = {},
): Promise<T> {
  const progress = ui.progress(running, options);
  const started = performance.now();
  try {
    const result = await work();
    progress.done(ui.terminal ? done : `${done} (${duration(performance.now() - started)})`);
    return result;
  } catch (error) {
    progress.fail(options.failed ?? `${running} failed`);
    throw error;
  }
}

/** Creates the repository. Stops at the first failing command, with what to do next. */
export async function executePlan(plan: Plan, deps: CreateDeps): Promise<CreateResult> {
  const { ui } = deps;
  const run = commands(plan, deps);
  const where = shownPath(plan.target, deps.cwd);
  await step(ui, `Creating ${where} and its git repository`, `Created ${where}`, async () => {
    mkdirSync(plan.target, { recursive: true });
    // git first: the preset's install runs the repository's `prepare` script, which installs the
    // git hooks and needs a git repository.
    await run.run(plan.init, "check that git is installed (git --version).");
    for (const file of plan.rootFiles) {
      writeFileSync(path.join(plan.target, file.path), file.content);
    }
  });
  await step(
    ui,
    "Installing Nx and @launchway/nx",
    "Installed Nx and @launchway/nx",
    () =>
      run.run(
        plan.install,
        `check the network and the registry (npm_config_registry), then run it again in ${plan.target}, followed by the preset command below. Or delete the folder and run create-launchway again.`,
      ),
    { timer: true },
  );

  await step(
    ui,
    "Writing the repository (the @launchway/nx preset: files, install, lockfile, formatting)",
    "Wrote the repository",
    async () => {
      const folder = mkdtempSync(path.join(deps.tmpdir, "create-launchway-"));
      const answersFile = path.join(folder, "answers.json");
      try {
        writeFileSync(answersFile, plan.answersJson);
        const preset = {
          ...plan.preset,
          args: plan.preset.args.map((arg) => arg.replace(ANSWERS_FILE, answersFile)),
        };
        await run.run(
          preset,
          `fix what the preset reports, then delete ${plan.target} and run create-launchway again (create-launchway --print-answers saves the answers to replay with --answers).`,
        );
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
      if (plan.profilesFile !== undefined) {
        const file = path.join(plan.target, plan.profilesFile.path);
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, plan.profilesFile.content);
      }
    },
    { timer: true, failed: "The @launchway/nx preset failed" },
  );

  const name = await deps.runner.run("git", ["config", "user.name"], {
    cwd: plan.target,
    capture: true,
  });
  const email = await deps.runner.run("git", ["config", "user.email"], {
    cwd: plan.target,
    capture: true,
  });
  if (
    name.status !== 0 ||
    name.stdout.trim() === "" ||
    email.status !== 0 ||
    email.stdout.trim() === ""
  ) {
    ui.warn("No first commit: git doesn't know who you are (user.name and user.email).");
    run.clean();
    return { committed: false };
  }
  const commit = async () => {
    for (const command of plan.commit) {
      await run.run(
        command,
        `the repository is created; fix what the git hook reports (for example install gitleaks), then run in ${plan.target}: ${plan.commit.map(commandLine).join(" && ")}`,
      );
    }
  };
  await step(ui, "Making the first commit", "Made the first commit on main", commit, {
    failed: "The first commit failed",
  });
  run.clean();
  return { committed: true };
}

/** The file of the new repository (written by the preset) with every next step in full. */
export const NEXT_STEPS_FILE = "NEXT-STEPS.md";

/** The width the next steps fit in: they are printed after the frame, to copy from. */
const NEXT_STEPS_WIDTH = 80;

/**
 * The numbered steps, `  1. label  command`, with the commands lined up after the longest label;
 * a step whose line wouldn't fit gets its command on the next line.
 */
function rows(first: number, steps: readonly (readonly [string, string])[]): string[] {
  const width = Math.max(...steps.map(([label]) => label.length));
  return steps.flatMap(([label, command], i) => {
    const start = `  ${first + i}. ${label}`;
    const line = `  ${first + i}. ${label.padEnd(width)}  ${command}`;
    return line.length <= NEXT_STEPS_WIDTH ? [line] : [start, `       ${command}`];
  });
}

/**
 * What to do after the repository exists, in a few lines of at most 80 columns: check it, make
 * the first commit if git couldn't, put it on GitHub, check the config, set up the accounts, add
 * a project. Each step in full is in the repository's NEXT-STEPS.md, which the preset writes.
 * Plain lines, printed after the frame so the commands copy cleanly.
 */
export function nextSteps(
  answers: LaunchwayAnswers,
  target: string,
  cwd: string,
  commit: { readonly committed: boolean; readonly message: string },
): string[] {
  const relative = path.relative(cwd, target) || ".";
  const later = [
    ...(answers.devops.account === undefined ? ["devops"] : []),
    ...answers.environments.filter((env) => env.account === undefined).map((env) => env.name),
  ];
  const file = relative === "." ? NEXT_STEPS_FILE : `${relative}/${NEXT_STEPS_FILE}`;
  const header = `Next steps (the details are in ${file}):`;
  const commands = (committed: boolean): [string, string][] => [
    ["Run the checks:", committed ? `cd ${relative} && pnpm check` : "pnpm check"],
    ["Put it on GitHub, protect main:", "pnpm github:setup"],
    later.length > 0
      ? ["Fill in the IDs left for later:", `${CONFIG_FILE} (${later.join(", ")})`]
      : ["Check the accounts and emails:", CONFIG_FILE],
    ["Set up AWS, once, from a laptop:", `see ${NEXT_STEPS_FILE}`],
    ["Add a domain and a project:", "pnpm new domain <name>"],
  ];
  return [
    header.length <= NEXT_STEPS_WIDTH
      ? header
      : `Next steps (the details are in ${NEXT_STEPS_FILE}, in the new repository):`,
    ...(commit.committed
      ? rows(1, commands(true))
      : [
          "  1. Make the first commit, once git knows who you are:",
          `       git config --global user.name "Your Name"`,
          `       git config --global user.email "you@example.com"`,
          `       cd ${relative}`,
          `       git add -A && git commit -m ${JSON.stringify(commit.message)}`,
          ...rows(2, commands(false)),
        ]),
  ];
}
