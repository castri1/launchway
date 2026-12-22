/**
 * The safety checks that run before `account:bootstrap` or `account:deploy` changes anything
 * (design.md section 5, "Keeping laptop deployments safe").
 */
import type { Account, Environment, SecuritySwitches } from "@launchway/config";
import { callerIdentity } from "@launchway/platform-shared";
import type { CommandRunner } from "./runner.ts";

/** The devops account as these commands need it: its ID, region and security switches. */
export type DevopsConfig = Account & { readonly security?: SecuritySwitches };

export interface AccountsConfig {
  /** Optional here so that a missing devops account is reported, not a crash. */
  readonly devops: DevopsConfig | undefined;
  readonly environments: readonly Environment[];
}

export interface Target {
  /** `devops` or an environment name. */
  readonly name: string;
  readonly account: string;
  readonly region: string;
  /** Set for environments; unset for devops. */
  readonly environment?: Environment;
  /** The account's optional security modules (an environment's, or devops'). */
  readonly security?: SecuritySwitches;
}

const ACCOUNT_ID = /^\d{12}$/;
const CONFIG_FILE = "platform/config/environments.ts";

function hasDevops(config: AccountsConfig): config is AccountsConfig & { devops: Account } {
  return config.devops !== undefined && ACCOUNT_ID.test(config.devops.account);
}

/** The account named on the command line: `devops` or one of the environments. */
export function resolveTarget(name: string | undefined, config: AccountsConfig): Target {
  const valid = ["devops", ...config.environments.map((env) => env.name)];
  if (name === undefined || name === "") {
    throw new Error(`name the account to set up. Valid accounts: ${valid.join(", ")}.`);
  }
  if (name === "devops") {
    if (!hasDevops(config)) {
      throw new Error(
        `the devops account is not in ${CONFIG_FILE}. Fix: set \`devops\` to its 12-digit account ID and region.`,
      );
    }
    const { account, region, security } = config.devops;
    return { name, account, region, ...(security ? { security } : {}) };
  }
  const environment = config.environments.find((env) => env.name === name);
  if (environment === undefined) {
    throw new Error(
      `"${name}" is not an account in ${CONFIG_FILE}. Valid accounts: ${valid.join(", ")}. ` +
        'To add an environment, add it to that file first (design.md section 5, "Setting up an account").',
    );
  }
  return {
    name,
    account: environment.account,
    region: environment.region,
    environment,
    security: environment.security,
  };
}

/**
 * Finds the example values still in an account's settings (`example.com` emails, the
 * `example-org` GitHub owner, the 111…/222…/333… account IDs). Supplied by platform/config.
 */
export type FindPlaceholders = (account: Account) => readonly string[];

/**
 * Stops while an account still has example values: deploying them would send alerts nowhere,
 * trust the wrong GitHub owner, or target an account that is not ours.
 */
export function refusePlaceholders(
  label: string,
  account: Account,
  findPlaceholders: FindPlaceholders,
): void {
  const problems = findPlaceholders(account);
  if (problems.length === 0) return;
  throw new Error(
    `${label} still has example values in ${CONFIG_FILE}. Nothing was changed.\n` +
      `${problems.map((p) => `  - ${p}`).join("\n")}\n` +
      `Fix: edit ${CONFIG_FILE} with the real values, merge it through a pull request, and run the command again.`,
  );
}

/** An environment trusts the devops account, so devops must be configured first. */
export function requireDevops(target: Target, config: AccountsConfig): Account | undefined {
  if (target.environment === undefined) return undefined;
  if (!hasDevops(config)) {
    throw new Error(
      `${target.name} must trust the devops account, but devops is not in ${CONFIG_FILE}. ` +
        "Fix: add the devops account ID and region there, and set up devops first " +
        "(`pnpm account:bootstrap devops`, then `pnpm account:deploy devops`).",
    );
  }
  return config.devops;
}

/** Stops unless `profile` signs in to the target account. */
export async function verifyIdentity(
  runner: CommandRunner,
  profile: string,
  target: Target,
  log: (line: string) => void,
): Promise<void> {
  const identity = await callerIdentity(runner, profile);
  if (!identity.ok) {
    if (identity.expired) {
      throw new Error(
        `the sign-in for profile ${profile} has expired (${identity.message}). ` +
          `Fix: run \`aws sso login --profile ${profile}\`, then run the command again.`,
      );
    }
    throw new Error(
      `could not check which account profile ${profile} signs in to: ${identity.message}. ` +
        `Fix: run \`aws sts get-caller-identity --profile ${profile}\` and solve what it reports ` +
        `(for an IAM Identity Center profile, \`aws sso login --profile ${profile}\`).`,
    );
  }
  if (identity.account !== target.account) {
    throw new Error(
      `wrong account: profile ${profile} signs in to account ${identity.account}, but ${target.name} ` +
        `is account ${target.account} in ${CONFIG_FILE}. Nothing was changed. ` +
        `Fix: pass --profile with a profile for account ${target.account}, or remove the entry for ` +
        `${target.account} from .launchway/profiles.local.json so the command asks again.`,
    );
  }
  log(`Signed in to ${target.name} (${target.account}) as ${identity.arn}.`);
}

const WHY =
  "Account setup is deployed from a laptop, not by a pipeline, so the only guarantee that it " +
  "matches what was reviewed is to deploy from a clean main that equals origin/main " +
  '(design.md section 5, "Keeping laptop deployments safe").';

function firstLine(text: string): string {
  return text.trim().split("\n")[0] ?? "";
}

/** What the git check found, kept for the local deployment record. */
export interface GitState {
  /** The commit checked out (`git rev-parse HEAD`), or `unknown`. */
  readonly commit: string;
  /** True when the working tree had uncommitted or untracked changes. */
  readonly dirty: boolean;
  /** True when the tree was clean, on `main` and equal to `origin/main`. */
  readonly reviewed: boolean;
}

/**
 * Checks that the working tree is clean, on `main` and equal to `origin/main` (after a fetch).
 * With `allowDirty`, problems are printed as a warning instead of stopping.
 */
export async function checkGit(
  runner: CommandRunner,
  allowDirty: boolean,
  log: (line: string) => void,
): Promise<GitState> {
  const git = (...args: string[]) => runner.run("git", args, { capture: true });
  const problems: string[] = [];

  const status = await git("status", "--porcelain");
  if (status.status !== 0) {
    throw new Error(
      `git could not read the working tree: ${firstLine(status.stderr)}. Fix: run the command inside the repository.`,
    );
  }
  const changed = status.stdout.split("\n").filter((line) => line.trim() !== "");
  if (changed.length > 0) {
    problems.push(
      `The working tree has ${changed.length} uncommitted change(s), for example \`${changed[0]?.trim()}\`. ` +
        "Fix: merge them through a pull request, or set them aside with `git stash -u`.",
    );
  }

  const branch = firstLine((await git("rev-parse", "--abbrev-ref", "HEAD")).stdout);
  const commit = firstLine((await git("rev-parse", "HEAD")).stdout) || "unknown";
  if (branch !== "main") {
    problems.push(
      `The current branch is ${branch === "" ? "unknown" : `"${branch}"`}, not main. ` +
        "Fix: merge your change through a pull request, then `git switch main` and `git pull --ff-only`.",
    );
  }

  const fetch = await git("fetch", "--quiet", "origin", "main");
  if (fetch.status !== 0) {
    problems.push(
      `Could not fetch origin/main to compare with it: ${firstLine(fetch.stderr)}. ` +
        "Fix: check your network and that the `origin` remote exists (`git remote -v`).",
    );
  } else {
    const counts = await git("rev-list", "--left-right", "--count", "HEAD...origin/main");
    const [ahead = Number.NaN, behind = Number.NaN] = counts.stdout.trim().split(/\s+/).map(Number);
    if (counts.status !== 0 || Number.isNaN(ahead) || Number.isNaN(behind)) {
      problems.push(
        `Could not compare HEAD with origin/main: ${firstLine(counts.stderr)}. Fix: \`git fetch origin main\`.`,
      );
    } else {
      if (behind > 0) {
        problems.push(
          `HEAD is ${behind} commit(s) behind origin/main. Fix: \`git pull --ff-only\`.`,
        );
      }
      if (ahead > 0) {
        problems.push(
          `HEAD has ${ahead} commit(s) that are not on origin/main, so they were not reviewed and merged. ` +
            "Fix: open a pull request with them, and deploy after it is merged.",
        );
      }
    }
  }

  const state = { commit, dirty: changed.length > 0, reviewed: problems.length === 0 };
  if (problems.length === 0) {
    log("Git: clean working tree on main, equal to origin/main.");
    return state;
  }
  if (!allowDirty) {
    throw new Error(
      `the code is not what was reviewed.\n${problems.map((p) => `  - ${p}`).join("\n")}\n${WHY}\n` +
        "Only in an emergency, rerun with --allow-dirty to go ahead anyway.",
    );
  }
  const bar = "!".repeat(78);
  log(
    [
      bar,
      "WARNING: --allow-dirty: deploying code that does not match origin/main.",
      ...problems.map((p) => `  - ${p}`),
      WHY,
      "Open a pull request with whatever you deploy now, so main catches up with the account.",
      bar,
    ].join("\n"),
  );
  return state;
}

/** A CloudFormation stack in the account, as `describe-stacks` reports it. */
export interface DeployedStack {
  readonly name: string;
  readonly status: string;
}

/** Account-setup stacks are named `platform-<part>` in CloudFormation (platform/accounts/README.md). */
const PLATFORM_PREFIX = "platform-";

/** The `aws` arguments that list the account's stacks (deleted ones are not returned). */
export function describeStacksArgs(profile: string, target: Target): string[] {
  return [
    "cloudformation",
    "describe-stacks",
    "--profile",
    profile,
    "--region",
    target.region,
    "--output",
    "json",
  ];
}

interface ListedStack {
  readonly StackName?: string;
  readonly StackStatus?: string;
  readonly Tags?: { Key?: string; Value?: string }[];
}

/** Every stack in the target account and region (`describe-stacks`). Read-only. */
async function listStacks(
  runner: CommandRunner,
  profile: string,
  target: Target,
): Promise<ListedStack[]> {
  const args = describeStacksArgs(profile, target);
  const result = await runner.run("aws", args, { capture: true });
  if (result.status !== 0) {
    throw new Error(
      `could not list the stacks of ${target.name}: ${firstLine(result.stderr)}. Nothing was deployed. ` +
        `Fix: run \`aws ${args.join(" ")}\` and solve what it reports.`,
    );
  }
  let parsed: { Stacks?: ListedStack[] };
  try {
    parsed = JSON.parse(result.stdout || "{}");
  } catch {
    throw new Error(
      `\`aws cloudformation describe-stacks\` printed something that is not JSON. Nothing was deployed. ` +
        "Fix: check that no `output` setting or alias changes the AWS CLI's output.",
    );
  }
  return (parsed.Stacks ?? []).filter((stack) => stack.StackStatus !== "DELETE_COMPLETE");
}

function projectTag(stack: ListedStack): string | undefined {
  return stack.Tags?.find((tag) => tag.Key === "project")?.Value;
}

function deployedStack(stack: ListedStack): DeployedStack {
  return { name: stack.StackName as string, status: stack.StackStatus ?? "unknown" };
}

/**
 * The account-setup stacks deployed in the target account and region: names that start with
 * `platform-`, not deleted, and not tagged as another project's (a stack tagged `project` with
 * a value other than `accounts` belongs to something else, such as the pipelines). Read-only.
 */
export async function deployedPlatformStacks(
  runner: CommandRunner,
  profile: string,
  target: Target,
): Promise<DeployedStack[]> {
  return (await listStacks(runner, profile, target))
    .filter((stack) => stack.StackName?.startsWith(PLATFORM_PREFIX))
    .filter((stack) => {
      const project = projectTag(stack);
      return project === undefined || project === "accounts";
    })
    .map(deployedStack);
}

/**
 * The stacks of the pipelines app (platform/pipelines) deployed in devops: those tagged
 * `project=pipelines`, not deleted. Read-only.
 */
export async function deployedPipelineStacks(
  runner: CommandRunner,
  profile: string,
  target: Target,
): Promise<DeployedStack[]> {
  return (await listStacks(runner, profile, target))
    .filter((stack) => stack.StackName !== undefined && projectTag(stack) === "pipelines")
    .map(deployedStack);
}
