/**
 * Creates the repository: a few root files, Nx and @launchway/nx, then the `@launchway/nx:preset`
 * generator, which writes the whole repository (replacing those root files), installs, locks and
 * formats. The plan is data, so the dry run prints exactly what the real run does.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type LaunchwayAnswers, MAIN_RULESET_WHY, mainRulesetCommand } from "@launchway/config";
import type { CommandRunner } from "@launchway/platform-shared";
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

/** The dry run: the commands in order and the files written outside the preset. */
export function describePlan(plan: Plan, env: NodeJS.ProcessEnv): string[] {
  const registry = env.npm_config_registry ?? env.NPM_CONFIG_REGISTRY;
  const file = (planned: PlannedFile) => [
    `  ${path.join(plan.target, planned.path)}:`,
    ...planned.content
      .trimEnd()
      .split("\n")
      .map((line) => `      ${line}`),
  ];
  return [
    `Dry run: nothing was written. In ${plan.target}, create-launchway would:`,
    `  1. create the folder and run: ${commandLine(plan.init)}`,
    "  2. write package.json and pnpm-workspace.yaml (below)",
    `  3. run: ${commandLine(plan.install)}${registry ? `   (registry: ${registry})` : ""}`,
    `  4. write the answers to a temporary file and run: ${commandLine(plan.preset)}`,
    "     The preset writes the whole repository, installs, locks and formats. The temporary file is then deleted.",
    plan.profilesFile === undefined
      ? "  5. write no .launchway/profiles.local.json (no profile chosen for an account with an ID)"
      : "  5. write .launchway/profiles.local.json (below; git ignores it)",
    `  6. if git knows who you are (user.name and user.email): ${plan.commit.map(commandLine).join(" && ")}`,
    "",
    "Files written outside the preset:",
    ...plan.rootFiles.flatMap(file),
    ...(plan.profilesFile === undefined ? [] : file(plan.profilesFile)),
    "",
    "The answers the preset gets:",
    ...plan.answersJson
      .trimEnd()
      .split("\n")
      .map((line) => `      ${line}`),
  ];
}

export class CreateFailed extends Error {}

export interface CreateDeps {
  readonly runner: CommandRunner;
  /** The folder for the temporary answers file (the OS temp folder). */
  readonly tmpdir: string;
  readonly log: (line: string) => void;
}

export interface CreateResult {
  /** Whether the first commit was made; false when git has no identity. */
  readonly committed: boolean;
}

async function mustRun(deps: CreateDeps, plan: Plan, command: PlannedCommand, fix: string) {
  deps.log(`$ ${commandLine(command)}`);
  const result = await deps.runner.run(command.command, command.args, { cwd: plan.target });
  if (result.status !== 0) {
    throw new CreateFailed(
      `\`${commandLine(command)}\` failed in ${plan.target} (exit code ${result.status}).${
        result.stderr.trim() === "" ? "" : `\n${result.stderr.trim()}`
      }\nFix: ${fix}`,
    );
  }
}

/** Creates the repository. Stops at the first failing command, with what to do next. */
export async function executePlan(plan: Plan, deps: CreateDeps): Promise<CreateResult> {
  mkdirSync(plan.target, { recursive: true });
  // git first: the preset's install runs the repository's `prepare` script, which installs the
  // git hooks and needs a git repository.
  await mustRun(deps, plan, plan.init, "check that git is installed (git --version).");
  for (const file of plan.rootFiles) {
    writeFileSync(path.join(plan.target, file.path), file.content);
  }
  await mustRun(
    deps,
    plan,
    plan.install,
    `check the network and the registry (npm_config_registry), then run it again in ${plan.target}, followed by the preset command below. Or delete the folder and run create-launchway again.`,
  );

  const folder = mkdtempSync(path.join(deps.tmpdir, "create-launchway-"));
  const answersFile = path.join(folder, "answers.json");
  try {
    writeFileSync(answersFile, plan.answersJson);
    const preset = {
      ...plan.preset,
      args: plan.preset.args.map((arg) => arg.replace(ANSWERS_FILE, answersFile)),
    };
    await mustRun(
      deps,
      plan,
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
    deps.log(
      [
        "No first commit: git doesn't know who you are. Set your name and email, then commit:",
        `  git config --global user.name "Your Name"`,
        `  git config --global user.email "you@example.com"`,
        `  cd ${plan.target} && ${plan.commit.map(commandLine).join(" && ")}`,
      ].join("\n"),
    );
    return { committed: false };
  }
  for (const command of plan.commit) {
    await mustRun(
      deps,
      plan,
      command,
      `the repository is created; fix what the git hook reports (for example install gitleaks), then run in ${plan.target}: ${plan.commit.map(commandLine).join(" && ")}`,
    );
  }
  return { committed: true };
}

/** What to do after the repository exists: GitHub, then the accounts in order. */
export function nextSteps(answers: LaunchwayAnswers, target: string, cwd: string): string[] {
  const relative = path.relative(cwd, target) || ".";
  const later = [
    ...(answers.devops.account === undefined ? ["devops"] : []),
    ...answers.environments.filter((env) => env.account === undefined).map((env) => env.name),
  ];
  const accounts = ["devops", ...answers.environments.map((env) => env.name)];
  const { owner, repo } = answers.github;
  return [
    "Next steps:",
    `  cd ${relative}`,
    "  1. Create the GitHub repository and push:",
    `       gh repo create ${owner}/${repo} --private --source . --push`,
    ...(answers.github.ids === undefined
      ? [
          "     If its OIDC tokens turn out to use GitHub's immutable subject (use_immutable_subject: true in",
          `     gh api repos/${owner}/${repo}/actions/oidc/customization/sub), the pipelines' role must trust it by`,
          "     its numeric IDs: add them as devops.github.ids in platform/config/environments.ts, then commit",
          "     and push, before protecting main. The IDs:",
          `       gh api repos/${owner}/${repo} --jq '{owner: .owner.id, repo: .id}'`,
          "     Otherwise nothing is needed: the role trusts the repository by name.",
        ]
      : []),
    "     Protect main: changes only through pull requests approved by a code owner, no force push, no",
    `     deletion. ${MAIN_RULESET_WHY}`,
    // The closing EOF must start its line.
    ...mainRulesetCommand(owner, repo).map((line) => (line === "EOF" ? line : `       ${line}`)),
    ...(later.length > 0
      ? [
          `  2. Fill in the account IDs left for later (${later.join(", ")}) in platform/config/environments.ts,`,
          "     in a pull request. Pipelines and the account setup refuse placeholder IDs.",
        ]
      : ["  2. Check the accounts and emails in platform/config/environments.ts."]),
    "  3. Set up the accounts, devops first. A person runs these from a laptop (platform/accounts/README.md):",
    ...accounts.flatMap((account) => [
      `       pnpm account:bootstrap ${account}`,
      `       pnpm account:deploy ${account}${
        account === "devops"
          ? "   (then approve the GitHub connection in the console before confirming the pipelines deploy)"
          : ""
      }`,
    ]),
    "     Confirm the alerts email AWS sends for each account. After an environment's first deploy, set its",
    "     accountSetupVersion to 1 in platform/config/environments.ts, in a pull request.",
    "  4. Add a domain and a project: pnpm new domain <domain>, then pnpm new project <domain> <name> --kind api --lang ts",
  ];
}
