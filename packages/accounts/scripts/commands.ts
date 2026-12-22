/**
 * `pnpm account:bootstrap <account>` and `pnpm account:deploy <account>`: what a person runs from
 * a laptop to set up an AWS account (design.md section 5, "Setting up an account"). Every program
 * is started through the injected runner, so tests run these flows without AWS.
 */
import path from "node:path";
import type { Account, NatMode, SecuritySwitches } from "@launchway/config";
import { type ProfileDeps, resolveProfile } from "@launchway/platform-shared";
import {
  type AccountsConfig,
  checkGit,
  type DeployedStack,
  deployedPipelineStacks,
  deployedPlatformStacks,
  type FindPlaceholders,
  type GitState,
  refusePlaceholders,
  requireDevops,
  resolveTarget,
  type Target,
  verifyIdentity,
} from "./checks.ts";
import type { CommandRunner, Prompter } from "./runner.ts";

export interface Options {
  readonly command: "bootstrap" | "deploy";
  readonly account: string | undefined;
  /**
   * Skips our confirmation. Never skips the approval `cdk deploy` asks for broadening changes,
   * and has no effect with `allowDirty`, which always asks for the account name.
   */
  readonly yes: boolean;
  readonly allowDirty: boolean;
  readonly profile?: string;
}

export const USAGE =
  "usage: pnpm account:bootstrap <account> [--yes] [--allow-dirty] [--profile <name>]\n" +
  "       pnpm account:deploy <account> [--yes] [--allow-dirty] [--profile <name>]";

export function parseArgs(argv: readonly string[]): Options {
  const [command, ...rest] = argv;
  if (command !== "bootstrap" && command !== "deploy") throw new Error(USAGE);
  let account: string | undefined;
  let yes = false;
  let allowDirty = false;
  let profile: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] as string;
    if (arg === "--yes" || arg === "-y") yes = true;
    else if (arg === "--allow-dirty") allowDirty = true;
    else if (arg === "--profile") {
      profile = rest[++i];
      if (profile === undefined || profile.startsWith("-"))
        throw new Error(`--profile needs a name.\n${USAGE}`);
    } else if (arg.startsWith("--profile=")) profile = arg.slice("--profile=".length);
    else if (arg.startsWith("-") || account !== undefined) {
      throw new Error(`unexpected argument "${arg}".\n${USAGE}`);
    } else account = arg;
  }
  return { command, account, yes, allowDirty, ...(profile ? { profile } : {}) };
}

/** How to run a CDK app the commands deploy; see platform/accounts/README.md. */
export interface AccountApp {
  /** Directory the CDK CLI runs in (the app's directory). */
  readonly cwd: string;
  /** The `--app` command that synthesizes the app. */
  readonly app: string;
  /** Arguments that make the app synthesize only one account's stacks. */
  readonly selectArgs: (name: string) => readonly string[];
  /** The cloud assembly directory for one account, relative to `cwd`. */
  readonly outdir: (name: string) => string;
}

export interface Deps extends ProfileDeps {
  readonly runner: CommandRunner;
  readonly prompter: Prompter;
  readonly log: (line: string) => void;
  /** The repository root, where `cdk bootstrap` runs. */
  readonly root: string;
  readonly config: AccountsConfig;
  readonly app: AccountApp;
  /**
   * The pipelines app (platform/pipelines), which `account:deploy devops` deploys after the
   * account stacks. Run by path with the CDK CLI: the account scripts never import it.
   */
  readonly pipelinesApp: AccountApp;
  /** Reads a text file; used for the synthesized `manifest.json`. */
  readonly readFile: (file: string) => string;
  /** Appends text to a file, creating it and its directory; used for the deployment record. */
  readonly appendFile: (file: string, text: string) => void;
  /** The current time; used for the deployment record. */
  readonly now: () => Date;
  /** Lists an account's example values (platform/config); the commands stop if there are any. */
  readonly findPlaceholders: FindPlaceholders;
}

/** The local record of account deployments, one line each (ignored by git). */
export const DEPLOYMENTS_LOG = path.join(".launchway", "deployments.local.log");

/** The repository's CDK CLI (the `aws-cdk` package), run through pnpm. */
export const CDK = ["pnpm", "exec", "cdk"] as const;

/**
 * CDK's default execution policy. Projects create many kinds of resources, so the role
 * CloudFormation uses in an environment needs broad rights. Planned hardening: a permissions
 * boundary on the roles that stacks create (`--custom-permissions-boundary`), so that admin
 * rights here cannot be handed on.
 */
export const EXECUTION_POLICY = "arn:aws:iam::aws:policy/AdministratorAccess";

/** The `cdk bootstrap` arguments (after `cdk`) for an account. */
export function bootstrapArgs(
  target: Target,
  devops: Account | undefined,
  profile: string,
): string[] {
  const args = [
    "bootstrap",
    `aws://${target.account}/${target.region}`,
    "--profile",
    profile,
    "--termination-protection",
  ];
  if (target.environment !== undefined) {
    if (devops === undefined) throw new Error(`${target.name} needs the devops account to trust.`);
    args.push(
      "--trust",
      devops.account,
      "--trust-for-lookup",
      devops.account,
      "--cloudformation-execution-policies",
      EXECUTION_POLICY,
    );
  }
  return args;
}

/** NAT's fixed cost per mode, with the public IPv4 address each NAT gateway needs ($0.005 an hour). */
const NAT_COST: Record<NatMode, string> = {
  none: "no cost",
  single: "about $33 + about $3.65 for its public IPv4 address = about $36.65 a month",
  regional:
    "about $99 with three zones + about $3.65 per public IPv4 address (one per active zone, so about $11) = about $110 a month",
};

const ALL_OFF: SecuritySwitches = {
  waf: "off",
  cloudTrail: false,
  guardDuty: false,
  securityHub: false,
  inspector: false,
  orgPolicies: false,
};

/** The fixed-cost switches of an account (an environment or devops), as lines to print before asking. */
export function costLines(target: Target): string[] {
  const env = target.environment;
  const s = target.security ?? ALL_OFF;
  const modules: [string, boolean][] = [
    [`WAF (${s.waf})`, s.waf !== "off"],
    ["CloudTrail trail", s.cloudTrail],
    ["GuardDuty", s.guardDuty],
    ["Security Hub", s.securityHub],
    ["Inspector", s.inspector],
    ["Organization policies", s.orgPolicies],
  ];
  const on = modules.filter(([, enabled]) => enabled).map(([name]) => name);
  const off = modules
    .filter(([, enabled]) => !enabled)
    .map(([name]) => name.replace(/ \(off\)$/, ""));
  return [
    `Fixed-cost switches for ${target.name} (platform/config/environments.ts; costs are estimates, us-east-1):`,
    env === undefined
      ? "  NAT: none (devops has no VPC)"
      : `  NAT: ${env.nat} (${NAT_COST[env.nat]})`,
    `  Security modules on: ${on.length > 0 ? `${on.join(", ")} (each has a monthly cost; see design.md section 5, "What costs money")` : "none"}`,
    `  Security modules off: ${off.length > 0 ? off.join(", ") : "none"}`,
  ];
}

/** A synthesized stack: its CDK ID (`platform-baseline-staging`) and CloudFormation name (`platform-baseline`). */
export interface SynthesizedStack {
  readonly id: string;
  readonly stackName: string;
}

/**
 * The stacks in a synthesized cloud assembly (`manifest.json`). Every one must be for the target
 * account and region: the account app sets each stack's `env`, so a stack for another account
 * means the selection went wrong, and nothing is deployed.
 */
export function stacksFor(
  target: Target,
  manifestJson: string,
  appName = "the account app",
): SynthesizedStack[] {
  const manifest = JSON.parse(manifestJson) as {
    artifacts?: Record<
      string,
      { type?: string; environment?: string; properties?: { stackName?: string } }
    >;
  };
  const expected = `aws://${target.account}/${target.region}`;
  const stacks = Object.entries(manifest.artifacts ?? {}).filter(
    ([, artifact]) => artifact.type === "aws:cloudformation:stack",
  );
  if (stacks.length === 0) {
    throw new Error(
      `${appName} synthesized no stacks for ${target.name}. Nothing was deployed. ` +
        "Fix: check that it selects this account with `--context account=<name>` (platform/accounts/README.md).",
    );
  }
  const wrong = stacks.filter(([, artifact]) => artifact.environment !== expected);
  if (wrong.length > 0) {
    throw new Error(
      `${appName} synthesized stacks for another environment than ${expected}: ` +
        `${wrong.map(([id, artifact]) => `${id} (${artifact.environment ?? "no environment"})`).join(", ")}. ` +
        "Nothing was deployed. Fix: every stack needs `env` set to the target account and region.",
    );
  }
  return stacks.map(([id, artifact]) => ({ id, stackName: artifact.properties?.stackName ?? id }));
}

/** Deployed account-setup stacks that the new synthesis no longer has. */
export function leftBehind(
  deployed: readonly DeployedStack[],
  synthesized: readonly SynthesizedStack[],
): DeployedStack[] {
  const names = new Set(synthesized.map((stack) => stack.stackName));
  return deployed.filter((stack) => !names.has(stack.name));
}

/**
 * The warning, printed in the plan, for stacks that are deployed but no longer synthesized, with
 * the commands that remove one. Nothing deletes them automatically: deleting is irreversible.
 */
export function leftBehindLines(
  stacks: readonly DeployedStack[],
  target: Target,
  profile: string,
): string[] {
  if (stacks.length === 0) return [];
  const bar = "!".repeat(78);
  const where = `--profile ${profile} --region ${target.region}`;
  return [
    bar,
    `WARNING: ${stacks.length} stack(s) deployed in ${target.name} are no longer in the config.`,
    "This command never deletes stacks; deploying now leaves them as they are.",
    ...stacks.flatMap((stack) => [
      "",
      `  ${stack.name} (${stack.status})`,
      "  This stack is no longer in the config and keeps running (and costing) until you remove it.",
      ...(stack.name === "platform-waf"
        ? [
            "  First turn off the projects' WAF switch for this environment and redeploy the projects:",
            "  AWS refuses to delete a web ACL that is still attached to an API.",
          ]
        : []),
      "  To remove it, after this deploy:",
      `    aws cloudformation update-termination-protection --no-enable-termination-protection --stack-name ${stack.name} ${where}`,
      `    aws cloudformation delete-stack --stack-name ${stack.name} ${where}`,
    ]),
    "",
    "Retained resources (the CloudTrail and Config buckets, log groups) stay after the delete;",
    'remove them by hand if wanted. Full procedure: platform/accounts/README.md, "Turning a module off".',
    bar,
  ];
}

/** One line of the local deployment record (tab-separated). */
export function deploymentRecord(
  time: Date,
  target: Target,
  git: GitState,
  stacks: readonly SynthesizedStack[],
): string {
  return [
    time.toISOString(),
    `account=${target.name}`,
    `id=${target.account}`,
    `region=${target.region}`,
    `commit=${git.commit}`,
    `dirty=${git.dirty ? "yes" : "no"}`,
    `reviewed=${git.reviewed ? "yes" : "no"}`,
    `stacks=${stacks.map((stack) => stack.stackName).join(",")}`,
  ].join("\t");
}

function display(command: readonly string[]): string {
  return command
    .map((part) => (/^[\w@%+=:,./-]+$/.test(part) ? part : JSON.stringify(part)))
    .join(" ");
}

async function cdk(deps: Deps, args: readonly string[], cwd: string) {
  const [command, ...prefix] = CDK;
  return deps.runner.run(command, [...prefix, ...args], { cwd, capture: false });
}

/** The checks both commands run before anything changes, in this order. */
async function prepare(options: Options, deps: Deps) {
  const target = resolveTarget(options.account, deps.config);
  refusePlaceholders(target.name, sourceOf(target, deps.config), deps.findPlaceholders);
  const devops = options.command === "bootstrap" ? requireDevops(target, deps.config) : undefined;
  // An environment's bootstrap trusts the devops account ID: an example ID would trust a stranger.
  if (devops !== undefined) refusePlaceholders("devops", devops, deps.findPlaceholders);
  const profile = await resolveProfile(target, deps, options.profile);
  await verifyIdentity(deps.runner, profile, target, deps.log);
  const git = await checkGit(deps.runner, options.allowDirty, deps.log);
  return { target, devops, profile, git };
}

/** The target's own entry in the config: its environment, or the devops account. */
function sourceOf(target: Target, config: AccountsConfig): Account {
  return target.environment ?? config.devops ?? target;
}

async function confirm(
  options: Options,
  deps: Deps,
  target: Target,
  question: string,
): Promise<boolean> {
  if (options.allowDirty) {
    // Code that was not reviewed is never set up unattended: --yes does not apply.
    if (options.yes) deps.log("--allow-dirty: --yes does not apply; asking anyway.");
    const answer = await deps.prompter.ask(
      `${question} With --allow-dirty, type the account name (${target.name}) to go ahead:`,
    );
    if (answer === target.name) return true;
    deps.log(`Stopped: the answer was not "${target.name}". Nothing was changed.`);
    return false;
  }
  if (options.yes) {
    deps.log("--yes: going ahead without asking.");
    return true;
  }
  if (await deps.prompter.confirm(question)) return true;
  deps.log("Stopped. Nothing was changed.");
  return false;
}

/**
 * Synthesizes a CDK app into its deploy folder and returns its stacks, all of which must be for
 * the target account and region.
 */
async function synthesize(
  deps: Deps,
  app: AccountApp,
  target: Target,
  profile: string,
  appName: string,
): Promise<SynthesizedStack[]> {
  const outdir = app.outdir(target.name);
  const synth = await cdk(
    deps,
    [
      "synth",
      "--app",
      app.app,
      ...app.selectArgs(target.name),
      "--output",
      outdir,
      "--profile",
      profile,
      "--quiet",
    ],
    app.cwd,
  );
  if (synth.status !== 0) {
    throw new Error(
      "`cdk synth` failed; its output is above. Nothing was deployed. Fix the error and run again.",
    );
  }

  const manifestPath = path.join(app.cwd, outdir, "manifest.json");
  let manifest: string;
  try {
    manifest = deps.readFile(manifestPath);
  } catch {
    throw new Error(
      `\`cdk synth\` wrote no ${manifestPath}. Nothing was deployed. ` +
        `Fix: check that ${appName} synthesizes (platform/accounts/README.md).`,
    );
  }
  return stacksFor(target, manifest, appName);
}

/** Appends one line to the local deployment record; a failure is reported, not thrown. */
function record(deps: Deps, target: Target, git: GitState, stacks: readonly SynthesizedStack[]) {
  const file = path.join(deps.root, DEPLOYMENTS_LOG);
  try {
    deps.appendFile(file, `${deploymentRecord(deps.now(), target, git, stacks)}\n`);
    deps.log(`Recorded in ${DEPLOYMENTS_LOG}.`);
  } catch (error) {
    deps.log(
      `The deploy succeeded, but it could not be recorded in ${file}: ${(error as Error).message}`,
    );
  }
}

/** `pnpm account:bootstrap <account>`. Returns the exit code. */
export async function runBootstrap(options: Options, deps: Deps): Promise<number> {
  const { target, devops, profile } = await prepare(options, deps);
  const args = bootstrapArgs(target, devops, profile);

  deps.log(
    [
      "",
      `Bootstrap ${target.name}: account ${target.account}, ${target.region}, profile ${profile}.`,
      "  - Creates or updates the CDKToolkit stack, with termination protection on.",
      ...(devops === undefined
        ? ["  - Trusts no other account."]
        : [
            `  - Lets the devops account ${devops.account} deploy here and look up values here.`,
            "  - CloudFormation deploys with AdministratorAccess, CDK's default.",
          ]),
      `Command: ${display([...CDK, ...args])}`,
      "",
    ].join("\n"),
  );
  if (!(await confirm(options, deps, target, `Bootstrap ${target.name} (${target.account})?`)))
    return 1;

  const result = await cdk(deps, args, deps.root);
  if (result.status !== 0) {
    throw new Error(
      `\`cdk bootstrap\` failed with exit code ${result.status}; its output is above. ` +
        "Fix what it reports and run the command again; bootstrapping can be repeated safely.",
    );
  }
  deps.log(`Bootstrapped ${target.name}. Next: \`pnpm account:deploy ${target.name}\`.`);
  return 0;
}

/** `pnpm account:deploy <account>`. Returns the exit code. */
export async function runDeploy(options: Options, deps: Deps): Promise<number> {
  const { target, profile, git } = await prepare(options, deps);
  const { app } = deps;
  // Read-only: the account's platform stacks now, to find those the config no longer has.
  const deployed = await deployedPlatformStacks(deps.runner, profile, target);
  const outdir = app.outdir(target.name);

  deps.log(`Synthesizing the stacks of ${target.name} into ${outdir}…`);
  const synthesized = await synthesize(deps, app, target, profile, "the account app");
  const stacks = synthesized.map((stack) => stack.id);
  const orphans = leftBehind(deployed, synthesized);

  // Diff and deploy read the same synthesized output, so what is shown is what is deployed.
  const diff = await cdk(deps, ["diff", "--app", outdir, "--profile", profile, ...stacks], app.cwd);
  if (diff.status !== 0) {
    throw new Error("`cdk diff` failed; its output is above. Nothing was deployed.");
  }

  deps.log(
    [
      "",
      `Deploy to ${target.name}: account ${target.account}, ${target.region}, profile ${profile}.`,
      "Stacks:",
      ...stacks.map((stack) => `  - ${stack}`),
      ...costLines(target),
      "IAM and security-group changes that widen access will still need your approval in `cdk deploy`.",
      ...leftBehindLines(orphans, target, profile),
      "",
    ].join("\n"),
  );
  if (
    !(await confirm(
      options,
      deps,
      target,
      `Deploy these changes to ${target.name} (${target.account})?`,
    ))
  )
    return 1;

  const deploy = await cdk(
    deps,
    [
      "deploy",
      "--app",
      outdir,
      "--profile",
      profile,
      "--require-approval",
      "broadening",
      ...stacks,
    ],
    app.cwd,
  );
  if (deploy.status !== 0) {
    throw new Error(
      `\`cdk deploy\` failed with exit code ${deploy.status}; its output is above. ` +
        "CloudFormation rolls back a failed stack. Fix the error, merge the fix, and run the command again.",
    );
  }
  deps.log(`Deployed ${target.name}.`);
  record(deps, target, git, synthesized);
  if (orphans.length > 0) {
    deps.log(
      `Still deployed but no longer in the config: ${orphans.map((stack) => stack.name).join(", ")}. ` +
        'To remove them, see platform/accounts/README.md, "Turning a module off".',
    );
  }
  // devops also holds the pipelines. They read what the account stacks publish (the GitHub
  // connection, the alerts topic), so they come after them.
  if (target.environment === undefined) return deployPipelines(options, deps, target, profile, git);
  return 0;
}

/**
 * Deploys the pipelines app (platform/pipelines) to devops, with the same safety as the account
 * stacks: the checks already passed, then synth, `cdk diff`, the plan, the question, and
 * `cdk deploy` from the same synthesized output. Needed once: after that, the pipelines app's
 * own pipeline updates it. Returns the exit code.
 */
async function deployPipelines(
  options: Options,
  deps: Deps,
  target: Target,
  profile: string,
  git: GitState,
): Promise<number> {
  const app = deps.pipelinesApp;
  const outdir = app.outdir(target.name);
  deps.log(`\nNext: the pipelines app (platform/pipelines). Synthesizing it into ${outdir}…`);
  const deployed = await deployedPipelineStacks(deps.runner, profile, target);
  const synthesized = await synthesize(deps, app, target, profile, "the pipelines app");
  const stacks = synthesized.map((stack) => stack.id);
  const orphans = leftBehind(deployed, synthesized);

  const diff = await cdk(deps, ["diff", "--app", outdir, "--profile", profile, ...stacks], app.cwd);
  if (diff.status !== 0) {
    throw new Error(
      "`cdk diff` of the pipelines app failed; its output is above. The account stacks are deployed; the pipelines were not. Fix the error and run the command again.",
    );
  }

  const first = deps.config.environments[0]?.name ?? "the first environment";
  deps.log(
    [
      "",
      `Deploy the pipelines to ${target.name}: account ${target.account}, ${target.region}, profile ${profile}.`,
      "Stacks:",
      ...stacks.map((stack) => `  - ${stack}`),
      "Cost: no fixed monthly cost. CodePipeline V2 charges per action-minute and CodeBuild per build-minute, each with 100 free minutes a month.",
      "CodePipeline starts every pipeline it creates once, on the latest commit of main. With the GitHub",
      `connection approved, each new pipeline deploys its unit to ${first}; later environments wait`,
      "for approval. Without it, those first runs fail at Source and alert. To approve it: AWS console,",
      "Developer Tools > Settings > Connections > platform-github > Update pending connection.",
      ...pipelinesLeftBehindLines(orphans),
      "",
    ].join("\n"),
  );
  if (
    !(await confirm(
      options,
      deps,
      target,
      `Deploy the pipelines to ${target.name} (${target.account})?`,
    ))
  )
    return 1;

  const deploy = await cdk(
    deps,
    [
      "deploy",
      "--app",
      outdir,
      "--profile",
      profile,
      "--require-approval",
      "broadening",
      ...stacks,
    ],
    app.cwd,
  );
  if (deploy.status !== 0) {
    throw new Error(
      `\`cdk deploy\` of the pipelines app failed with exit code ${deploy.status}; its output is above. ` +
        "CloudFormation rolls back a failed stack. Fix the error, merge the fix, and run the command again.",
    );
  }
  deps.log("Deployed the pipelines. From now on, the platform-pipelines pipeline updates them.");
  record(deps, target, git, synthesized);
  return 0;
}

/**
 * The stack that held the artifact bucket every pipeline shared, before each pipeline got its own
 * (platform/pipelines/README.md, "Artifact buckets").
 */
export const FORMER_SHARED_PIPELINES_STACK = "pipelines-shared";

/** The warning for pipeline stacks still deployed whose unit is gone. Nothing deletes them. */
export function pipelinesLeftBehindLines(stacks: readonly DeployedStack[]): string[] {
  if (stacks.length === 0) return [];
  const shared = stacks.find((stack) => stack.name === FORMER_SHARED_PIPELINES_STACK);
  const units = stacks.filter((stack) => stack !== shared);
  return [
    ...(units.length === 0
      ? []
      : [
          "",
          `WARNING: ${units.length} pipeline stack(s) are deployed but no longer synthesized (their unit is gone):`,
          ...units.map((stack) => `  - ${stack.name} (${stack.status})`),
        ]),
    ...(shared === undefined
      ? []
      : [
          "",
          `WARNING: ${shared.name} (${shared.status}) is deployed but no longer synthesized: each pipeline now has its own`,
          "artifact bucket, and no pipeline reads the shared one once this deploy has updated them. Its bucket",
          "is kept when the stack is deleted; empty and delete it by hand afterwards if wanted.",
        ]),
    "This command never deletes stacks. To remove one, turn off its termination protection and delete it",
    'by hand after this deploy (platform/pipelines/README.md, "Removing a deploy unit").',
  ];
}
