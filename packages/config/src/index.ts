/**
 * @launchway/config: the types and checks of a Launchway repository's config, and the helpers
 * every Launchway package reads it with. The values are the repository's own:
 * `platform/config/environments.ts`, passed to `defineConfig()` in `platform/config/index.ts`.
 * Packages never import those values; they are given the config (`defineConfig`'s result, or
 * `loadRepoConfig(findRepoRoot(process.cwd()))` in a command).
 */
import type {
  Account,
  AccountSetup,
  DevopsAccount,
  Environment,
  EnvironmentConfig,
  LaunchwayConfig,
  PipelineCompute,
  PipelinesConfig,
} from "./types.ts";

export type { EnvironmentAnswers, LaunchwayAnswers } from "./answers.ts";
export {
  configFromAnswers,
  DEFAULT_BUDGET_USD,
  defaultProduction,
  PLACEHOLDER_COUNT,
  placeholderAccountId,
  productionOf,
  validateAnswers,
} from "./answers.ts";
export type {
  AccountCosts,
  CostScope,
  FixedCost,
  FixedCostId,
  FixedCostLine,
  UsageCost,
} from "./costs.ts";
export {
  accountCosts,
  COST_SWITCHES_FILE,
  COSTS_AS_OF,
  COSTS_REGION,
  FIXED_COSTS,
  FREE_ITEMS,
  USAGE_COSTS,
} from "./costs.ts";
export { MAIN_RULESET_JSON, MAIN_RULESET_WHY, mainRulesetCommand } from "./github.ts";
export { findRepoRoot, loadRepoConfig, REPO_CONFIG_FILE } from "./repo.ts";
export type {
  Account,
  AccountSetup,
  Budget,
  DevopsAccount,
  Environment,
  EnvironmentConfig,
  GitHubRepository,
  LaunchwayConfig,
  NatMode,
  PipelineCompute,
  PipelineComputeChoice,
  PipelinesConfig,
  ProjectApiSwitches,
  SecuritySwitches,
  WafMode,
} from "./types.ts";

const NAME = /^[a-z][a-z0-9-]{0,19}$/;
const ACCOUNT_ID = /^\d{12}$/;
const REGION = /^[a-z]{2}(-[a-z]+)+-\d$/;
const NAT_MODES = new Set(["none", "single", "regional"]);
const WAF_MODES = new Set(["off", "standard", "strict"]);
/** A plain email address; role addresses such as `aws-alerts@example.com`. */
const EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;
/** A lowercase DNS name with at least two labels, such as `staging.example.com`. */
const DNS_NAME = /^(?=.{1,240}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
/** A Route 53 hosted zone ID, such as `Z0123456789ABCDEFGHIJ`. */
const HOSTED_ZONE_ID = /^Z[A-Z0-9]{1,31}$/;
const GITHUB_OWNER = /^[A-Za-z0-9](-?[A-Za-z0-9]){0,38}$/;
const GITHUB_REPO = /^[A-Za-z0-9._-]{1,100}$/;
/** The most a budget can be set to here; a typo with extra zeros would make the alert useless. */
const MAX_BUDGET_USD = 1_000_000;

/**
 * Availability Zones in every VPC (design.md section 5, "Network"). Keep in step with
 * `PLATFORM_AZ_COUNT` in packages/cdk-patterns/src/parameters.ts, which can't be imported here.
 */
export const AZ_COUNT = 3;

/** The VPC's zones: `availabilityZones` if set, else `<region>a`, `<region>b`, `<region>c`. A new array each call. */
export function availabilityZonesOf(
  env: Pick<EnvironmentConfig, "region" | "availabilityZones">,
): string[] {
  return env.availabilityZones !== undefined
    ? [...env.availabilityZones]
    : ["a", "b", "c"].map((letter) => `${env.region}${letter}`);
}

/**
 * Checks an environment list and returns the problems found, or an empty list. Names and
 * accounts must be unique, the devops account must not be an environment, the VPC address
 * ranges must be valid IPv4 ranges that don't overlap, and production must be unambiguous
 * (`productionProblems`).
 */
export function validateEnvironments(
  list: readonly Environment[],
  devopsAccount: Account,
): string[] {
  const problems: string[] = [];
  if (list.length === 0) problems.push("The environment list is empty: add at least one.");

  const seenNames = new Set<string>();
  const seenAccounts = new Map<string, string>();
  const ranges: { name: string; cidr: string; start: number; end: number }[] = [];

  for (const env of list) {
    const label = `Environment "${env.name}"`;
    if (!NAME.test(env.name)) {
      problems.push(
        `${label}: the name must be lowercase letters, digits and dashes, start with a letter, and be at most 20 characters.`,
      );
    }
    if (env.name === "devops") {
      problems.push(`${label}: "devops" is the pipelines account, not an environment.`);
    }
    if (seenNames.has(env.name)) problems.push(`${label}: the name is used twice.`);
    seenNames.add(env.name);

    if (!ACCOUNT_ID.test(env.account)) {
      problems.push(`${label}: the account "${env.account}" is not a 12-digit AWS account ID.`);
    }
    if (env.account === devopsAccount.account) {
      problems.push(
        `${label}: uses the devops account ${env.account}. Each environment needs its own account.`,
      );
    }
    const other = seenAccounts.get(env.account);
    if (other !== undefined) {
      problems.push(`${label}: shares the account ${env.account} with "${other}".`);
    }
    seenAccounts.set(env.account, env.name);

    if (!REGION.test(env.region)) {
      problems.push(`${label}: "${env.region}" is not an AWS region name such as us-east-1.`);
    }
    if (!NAT_MODES.has(env.nat)) {
      problems.push(`${label}: nat must be "none", "single" or "regional".`);
    }
    if (
      env.accountSetupVersion !== undefined &&
      !(
        Number.isInteger(env.accountSetupVersion) &&
        env.accountSetupVersion >= 0 &&
        env.accountSetupVersion <= LATEST_ACCOUNT_SETUP_VERSION
      )
    ) {
      problems.push(
        `${label}: accountSetupVersion must be a whole number from 0 to ${LATEST_ACCOUNT_SETUP_VERSION}, the version of the account setup deployed to it with pnpm account:deploy ${env.name}.`,
      );
    }
    if (!WAF_MODES.has(env.security.waf)) {
      problems.push(`${label}: security.waf must be "off", "standard" or "strict".`);
    }
    for (const origin of env.allowedOrigins ?? []) {
      if (!/^https:\/\/[a-z0-9.-]+(:\d+)?$/.test(origin)) {
        problems.push(
          `${label}: allowed origin "${origin}" must look like https://host, with no path or trailing slash.`,
        );
      }
    }

    if (env.dnsDomain !== undefined && !DNS_NAME.test(env.dnsDomain)) {
      problems.push(
        `${label}: dnsDomain "${env.dnsDomain}" must be a lowercase DNS name such as staging.example.com (the API address becomes api.<dnsDomain>).`,
      );
    }
    if (env.dnsDomain !== undefined && env.hostedZoneId === undefined) {
      problems.push(
        `${label}: dnsDomain needs hostedZoneId, the ID of an existing Route 53 hosted zone in the account that holds api.${env.dnsDomain}.`,
      );
    }
    if (env.hostedZoneId !== undefined && env.dnsDomain === undefined) {
      problems.push(`${label}: hostedZoneId is set without dnsDomain; set both or neither.`);
    }
    if (env.projectApis?.attachWaf === true && env.security.waf === "off") {
      problems.push(
        `${label}: projectApis.attachWaf is on but security.waf is "off", so there is no web ACL to attach to. Turn the module on first: set security.waf, merge, and deploy the account with pnpm account:deploy ${env.name}. Then turn on projectApis.attachWaf in a second pull request. When turning WAF off, turn attachWaf off first.`,
      );
    }
    if (env.projectApis?.mapToDomain === true && env.dnsDomain === undefined) {
      problems.push(
        `${label}: projectApis.mapToDomain is on but dnsDomain is not set, so there is no API domain to map to. Set dnsDomain and hostedZoneId first, merge, and deploy the account with pnpm account:deploy ${env.name}. Then turn on projectApis.mapToDomain in a second pull request. When removing the domain, turn mapToDomain off first.`,
      );
    }
    if (env.hostedZoneId !== undefined && !HOSTED_ZONE_ID.test(env.hostedZoneId)) {
      problems.push(
        `${label}: hostedZoneId "${env.hostedZoneId}" is not a Route 53 hosted zone ID such as Z0123456789ABCDEFGHIJ.`,
      );
    }
    problems.push(...accountSetupProblems(label, env as Partial<EnvironmentConfig>));
    const config = env as Partial<EnvironmentConfig>;
    if (config.events !== undefined) {
      const days = config.events.retentionDays;
      if (!Number.isInteger(days) || days < 1 || days > 365) {
        problems.push(
          `${label}: events.retentionDays must be a whole number of days from 1 to 365 (1 is included in the price).`,
        );
      }
    }
    if (config.availabilityZones !== undefined) {
      const zones = config.availabilityZones;
      const zone = new RegExp(`^${env.region.replace(/[^a-z0-9-]/g, "")}[a-z]$`);
      if (zones.length !== AZ_COUNT || new Set(zones).size !== zones.length) {
        problems.push(`${label}: availabilityZones must list ${AZ_COUNT} different zones.`);
      }
      for (const z of zones) {
        if (!zone.test(z)) {
          problems.push(
            `${label}: availability zone "${z}" is not a zone of ${env.region}, such as ${env.region}a.`,
          );
        }
      }
    }

    const range = parseCidr(env.cidr);
    if (range === undefined) {
      problems.push(`${label}: "${env.cidr}" is not an IPv4 address range such as 10.10.0.0/16.`);
      continue;
    }
    for (const r of ranges) {
      if (range.start <= r.end && r.start <= range.end) {
        problems.push(`${label}: the range ${env.cidr} overlaps ${r.cidr} of "${r.name}".`);
      }
    }
    ranges.push({ name: env.name, cidr: env.cidr, ...range });
  }
  problems.push(...productionProblems(list));
  if (!ACCOUNT_ID.test(devopsAccount.account)) {
    problems.push(
      `The devops account "${devopsAccount.account}" is not a 12-digit AWS account ID.`,
    );
  }
  return problems;
}

/** The names that mean production when no environment sets `production`. */
const PRODUCTION_NAMES = ["prod", "production"];

/**
 * Checks `production`: it is only ever `true`. When some environment sets it, every environment
 * named `prod` or `production` sets it too. When none sets it (production is then the last
 * environment, `isProduction`), no environment named `prod` or `production` comes before the
 * last one, and no earlier environment has `approvalBefore` while the last one doesn't. Those
 * happen when an environment is added after production in a repository created before
 * `production` existed (0.1.0 and 0.2.0 wrote `approvalBefore` only on production): the new one
 * would silently become production, and the real one would lose its approval, deletion
 * protection and backups.
 */
function productionProblems(list: readonly Environment[]): string[] {
  const problems: string[] = [];
  for (const env of list) {
    const production: unknown = env.production;
    if (production !== undefined && production !== true) {
      problems.push(
        `Environment "${env.name}": production can only be true. Remove it from environments that are not production.`,
      );
    }
  }
  const last = list.at(-1);
  const marked = list.some((e) => e.production === true);
  if (marked) {
    // An environment named like production but not marked would get no approval or protection.
    for (const env of list) {
      if (PRODUCTION_NAMES.includes(env.name) && env.production !== true) {
        problems.push(
          `Environment "${env.name}" is named like production but isn't marked production, while ${list
            .filter((e) => e.production === true)
            .map((e) => e.name)
            .join(
              ", ",
            )} is: ${env.name} would get no approval of its own, deletion protection or backups. Mark it with production: true, or rename it.`,
        );
      }
    }
  } else if (last !== undefined) {
    for (const env of list.slice(0, -1)) {
      if (PRODUCTION_NAMES.includes(env.name)) {
        problems.push(
          `Environment "${env.name}" comes before "${last.name}", and no environment sets production, so "${last.name}" is production (the last environment) and ${env.name} is not: it would get no approval of its own, deletion protection or backups. Mark production explicitly: add production: true to ${env.name} (and to any other environment that serves real users).`,
        );
      }
    }
    // 0.1.0 and 0.2.0 wrote approvalBefore only on production, the last environment. An earlier
    // environment with it and a last one without means an environment was added after
    // production, which would silently become production.
    const approved = list.slice(0, -1).filter((e) => e.approvalBefore === true);
    if (approved.length > 0 && last.approvalBefore !== true) {
      problems.push(
        `No environment is marked production, so the last one (${last.name}) would be. ${approved
          .map((e) => e.name)
          .join(
            ", ",
          )} ${approved.length === 1 ? "has an approval, which" : "have an approval, which"} 0.1.0 and 0.2.0 wrote only on production: add production: true to the environment that is production.`,
      );
    }
  }
  return problems;
}

/**
 * Checks the account setup settings that are present: budget amount and email, alert email.
 * With `required`, missing ones are problems too.
 */
function accountSetupProblems(
  label: string,
  setup: Partial<AccountSetup>,
  required = false,
): string[] {
  const problems: string[] = [];
  if (setup.budget === undefined) {
    if (required) problems.push(`${label}: budget is missing: add budget: { monthlyUsd, email }.`);
  } else {
    const { monthlyUsd, email } = setup.budget;
    if (!Number.isFinite(monthlyUsd) || monthlyUsd <= 0 || monthlyUsd > MAX_BUDGET_USD) {
      problems.push(
        `${label}: budget.monthlyUsd must be a number of US dollars above 0 and at most ${MAX_BUDGET_USD}.`,
      );
    }
    if (!EMAIL.test(email)) {
      problems.push(`${label}: budget.email "${email}" is not an email address.`);
    }
  }
  if (setup.alertEmail === undefined) {
    if (required) problems.push(`${label}: alertEmail is missing.`);
  } else if (!EMAIL.test(setup.alertEmail)) {
    problems.push(`${label}: alertEmail "${setup.alertEmail}" is not an email address.`);
  }
  return problems;
}

/** Checks the devops account's settings: account ID, region, budget, alerts, GitHub and security switches. */
export function validateDevops(account: DevopsAccount): string[] {
  const label = "The devops account";
  const problems: string[] = [];
  if (!ACCOUNT_ID.test(account.account)) {
    problems.push(`${label}: "${account.account}" is not a 12-digit AWS account ID.`);
  }
  if (!REGION.test(account.region)) {
    problems.push(`${label}: "${account.region}" is not an AWS region name such as us-east-1.`);
  }
  problems.push(...accountSetupProblems(label, account, true));
  if (!GITHUB_OWNER.test(account.github?.owner ?? "")) {
    problems.push(
      `${label}: github.owner "${account.github?.owner}" is not a GitHub user or organization name.`,
    );
  }
  if (!GITHUB_REPO.test(account.github?.repo ?? "") || /^\.+$/.test(account.github?.repo ?? "")) {
    problems.push(
      `${label}: github.repo "${account.github?.repo}" is not a GitHub repository name.`,
    );
  }
  const ids = account.github?.ids;
  if (
    ids !== undefined &&
    !(
      Number.isSafeInteger(ids.owner) &&
      ids.owner > 0 &&
      Number.isSafeInteger(ids.repo) &&
      ids.repo > 0
    )
  ) {
    problems.push(
      `${label}: github.ids must hold the owner's and the repository's positive numeric IDs, as in the sub_claim_prefix of \`gh api repos/<owner>/<repo>/actions/oidc/customization/sub\`.`,
    );
  }
  if (account.security?.waf !== "off") {
    problems.push(`${label}: security.waf must be "off": devops serves no API or site.`);
  }
  return problems;
}

/**
 * Everything the account setup needs: `validateEnvironments`, `validateDevops`, and every
 * environment's budget, alert email and event settings present.
 */
export function validateAccountSetup(
  list: readonly EnvironmentConfig[],
  devopsAccount: DevopsAccount,
): string[] {
  const problems = [...validateEnvironments(list, devopsAccount), ...validateDevops(devopsAccount)];
  for (const env of list) {
    const label = `Environment "${env.name}"`;
    if (env.budget === undefined)
      problems.push(`${label}: budget is missing: add budget: { monthlyUsd, email }.`);
    if (env.alertEmail === undefined) problems.push(`${label}: alertEmail is missing.`);
    if (env.events === undefined)
      problems.push(`${label}: events is missing: add events: { retentionDays: 1 }.`);
  }
  return problems;
}

/** Email domains reserved for examples (RFC 2606): mail to them goes nowhere. */
const PLACEHOLDER_EMAIL_DOMAINS = ["example.com", "example.org"] as const;
/** The GitHub owner the template ships with. */
const PLACEHOLDER_GITHUB_OWNER = "example-org";
/** The account IDs the template ships with: devops, staging and prod. */
const PLACEHOLDER_ACCOUNT_IDS = ["111111111111", "222222222222", "333333333333"] as const;

/**
 * Whether an account ID is one of the placeholders the template ships with, which
 * `create-launchway` also writes for an account whose ID isn't known yet (111111111111,
 * 222222222222, 333333333333). Those may be real accounts of someone else: nothing may deploy
 * to them or trust them.
 */
export function isPlaceholderAccountId(account: string): boolean {
  return (PLACEHOLDER_ACCOUNT_IDS as readonly string[]).includes(account);
}

/**
 * What each version of the account setup (platform/accounts) adds that the pipelines rely on.
 * An environment's `accountSetupVersion` says which version a person has deployed to it.
 */
export const accountSetupVersions = {
  /** The change-set role (`CHANGE_SET_ROLE_NAME`), used by Prepare before an approval. */
  changeSetRole: 1,
} as const;

/** The newest account setup version: what `pnpm account:deploy` deploys today. */
export const LATEST_ACCOUNT_SETUP_VERSION = 1;

/**
 * The role, in every environment account, that a pipeline's Prepare step assumes to create the
 * change sets a person then approves (platform/accounts, `ChangeSetsStack`). It can create,
 * describe and delete change sets named `launchway-*`, but can't execute them or change a stack.
 */
export const CHANGE_SET_ROLE_NAME = "platform-change-sets";

/** The ARN of an environment account's change-set role. */
export function changeSetRoleArn(env: Pick<Account, "account">): string {
  return `arn:aws:iam::${env.account}:role/${CHANGE_SET_ROLE_NAME}`;
}

/**
 * The IAM path of the devops roles of every pipeline's Prepare step for one environment, such as
 * `/pipeline-prepare/prod/`. The change-set role of that environment's account trusts only roles
 * under this path (`aws:PrincipalArn`), so the path is part of the trust: platform/pipelines puts
 * its Prepare roles there, and nothing else should be.
 */
export function prepareRolePath(environment: string): string {
  return `/pipeline-prepare/${environment}/`;
}

/** The pattern of the ARNs of the Prepare roles of one environment, in the devops account. */
export function prepareRoleArnPattern(devopsAccount: string, environment: string): string {
  return `arn:aws:iam::${devopsAccount}:role${prepareRolePath(environment)}*`;
}

type PipelineEnvironment = Account &
  Pick<Environment, "name" | "approvalBefore" | "accountSetupVersion" | "production">;

/** Whether a person has deployed the change-set role to this environment's account. */
export function hasChangeSetRole(env: Pick<Environment, "accountSetupVersion">): boolean {
  return (env.accountSetupVersion ?? 0) >= accountSetupVersions.changeSetRole;
}

/** Why pipelines can't deploy to an environment yet, if they can't. */
export type NotDeployable =
  | { readonly reason: "placeholder"; readonly environment: string }
  | { readonly reason: "account-setup"; readonly environment: string; readonly message: string };

/**
 * The first environment, in order, that pipelines can't deploy to yet, and why: its account ID
 * is still a placeholder, or it needs approval and its account doesn't have the change-set role
 * yet (`accountSetupVersion` below `accountSetupVersions.changeSetRole`).
 */
export function firstNotDeployable(
  environments: readonly PipelineEnvironment[],
): NotDeployable | undefined {
  for (const env of environments) {
    if (isPlaceholderAccountId(env.account)) {
      return { reason: "placeholder", environment: env.name };
    }
    if (needsApproval(env, environments) && !hasChangeSetRole(env)) {
      return {
        reason: "account-setup",
        environment: env.name,
        message: `Environment "${env.name}" needs an approval, so every pipeline prepares its change sets with the role ${CHANGE_SET_ROLE_NAME} of account ${env.account}, which its account setup creates. The pipelines stop before ${env.name} until a person deploys it: run pnpm account:deploy ${env.name} first (from a laptop, on main), then set accountSetupVersion: ${accountSetupVersions.changeSetRole} for ${env.name} in platform/config/environments.ts and merge. See platform/pipelines/README.md, "Approvals".`,
      };
    }
  }
  return undefined;
}

/**
 * The environments pipelines deploy to: those given, in order, up to (not including) the first
 * they can't deploy to yet (`firstNotDeployable`):
 *
 * - one whose account ID is still a placeholder. A placeholder ID may be someone else's real
 *   account, so no pipeline may hold a role that reaches it;
 * - one that needs approval while its account doesn't have the change-set role yet: Prepare
 *   would have no role to create the change sets with (it never uses the deploy role).
 *
 * A change must not skip an environment that is not ready to reach a later one.
 * `release:status` reports the same list.
 */
export function deployableEnvironments<T extends PipelineEnvironment>(
  environments: readonly T[],
): readonly T[] {
  const stop = firstNotDeployable(environments);
  if (stop === undefined) return environments;
  return environments.slice(
    0,
    environments.findIndex((e) => e.name === stop.environment),
  );
}

/**
 * Returns the placeholder values that one account's settings still hold, as sentences a person
 * can act on, or an empty list. Placeholders are the `example.com` and `example.org` email
 * domains (and their subdomains), the `example-org` GitHub owner and the account IDs
 * 111111111111, 222222222222 and 333333333333.
 *
 * Validation and synthesis accept placeholders on purpose (CI and tests use them).
 * `pnpm account:deploy` refuses to deploy an account for which this returns problems, and the
 * pipelines stop before the first environment whose account ID is a placeholder.
 */
export function findPlaceholders(account: EnvironmentConfig | DevopsAccount): string[] {
  const label = "github" in account ? "The devops account" : `Environment "${account.name}"`;
  const problems: string[] = [];
  if (isPlaceholderAccountId(account.account)) {
    problems.push(
      `${label}: the account ID ${account.account} is a placeholder. Put the real 12-digit account ID in platform/config/environments.ts.`,
    );
  }
  const emails: [string, string | undefined][] = [
    ["budget.email", account.budget?.email],
    ["alertEmail", account.alertEmail],
  ];
  for (const [field, email] of emails) {
    const domain = email?.split("@")[1]?.toLowerCase();
    if (
      domain !== undefined &&
      PLACEHOLDER_EMAIL_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`))
    ) {
      problems.push(
        `${label}: ${field} "${email}" is a placeholder (${domain} is reserved for examples and receives no mail). Use a real shared mailbox.`,
      );
    }
  }
  if ("github" in account && account.github?.owner?.toLowerCase() === PLACEHOLDER_GITHUB_OWNER) {
    problems.push(
      `${label}: github.owner "${account.github.owner}" is a placeholder. Use the GitHub organization or user that owns this repository.`,
    );
  }
  return problems;
}

/** Every pipeline compute name, keyed so that the type checker notices a missing one. */
const PIPELINE_COMPUTE_NAMES: Record<PipelineCompute, true> = {
  "arm-small": true,
  "microvm-512mb": true,
  "microvm-1gb": true,
  "microvm-2gb": true,
  "microvm-4gb": true,
  "microvm-8gb": true,
};

/** The pipeline compute names, in order of size: `arm-small`, then the MicroVM sizes. */
export const pipelineComputes: readonly PipelineCompute[] = Object.keys(
  PIPELINE_COMPUTE_NAMES,
) as PipelineCompute[];

/** Whether a value is a pipeline compute name, such as `arm-small` or `microvm-1gb`. */
export function isPipelineCompute(value: unknown): value is PipelineCompute {
  return typeof value === "string" && Object.hasOwn(PIPELINE_COMPUTE_NAMES, value);
}

/** Checks the pipelines' settings and returns the problems found, or an empty list. */
export function validatePipelines(config: PipelinesConfig): string[] {
  const problems: string[] = [];
  for (const step of ["build", "deploy"] as const) {
    const value: unknown = config.compute?.[step];
    if (!isPipelineCompute(value)) {
      problems.push(
        `pipelines.compute.${step} is ${JSON.stringify(value)}, which is not a pipeline compute. Use one of: ${pipelineComputes.join(", ")}.`,
      );
    }
  }
  return problems;
}

/** Parses `a.b.c.d/n` into its first and last address as numbers, or undefined if invalid. */
export function parseCidr(cidr: string): { start: number; end: number } | undefined {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(cidr);
  if (!match) return undefined;
  const octets = match.slice(1, 5).map(Number);
  const prefix = Number(match[5]);
  if (octets.some((o) => o > 255) || prefix > 32) return undefined;
  const address = octets.reduce((acc, o) => acc * 256 + o, 0);
  const size = 2 ** (32 - prefix);
  if (address % size !== 0) return undefined; // host bits set, such as 10.10.1.0/16
  return { start: address, end: address + size - 1 };
}

/**
 * Checks a repository's config and returns it unchanged, or throws an error that lists every
 * problem: `validateAccountSetup` and `validatePipelines`. `platform/config/index.ts` exports its
 * result as `config`, so a repository with invalid settings fails as soon as anything loads it.
 */
export function defineConfig<T extends LaunchwayConfig>(config: T): T {
  const problems = [
    ...validateAccountSetup(config.environments, config.devops),
    ...validatePipelines(config.pipelines),
  ];
  if (problems.length > 0) {
    throw new Error(
      `platform/config/environments.ts is invalid:\n- ${problems.join("\n- ")}\nFix the list and run pnpm check again.`,
    );
  }
  return config;
}

/**
 * Returns the environment with this name from a list, or throws an error that lists the valid
 * names.
 */
export function getEnvironment<T extends Environment>(list: readonly T[], name: string): T {
  const env = list.find((e) => e.name === name);
  if (!env) {
    throw new Error(
      `Unknown environment "${name}". Valid names, in deployment order: ${list.map((e) => e.name).join(", ")}.`,
    );
  }
  return env;
}

/**
 * True for an environment that serves real users: one with `production: true` or, when no
 * environment of the list sets it, the last environment (as repositories created before
 * `production` existed have it). Several environments can be production, and production need
 * not be last. Patterns give its resources deletion protection and backups.
 */
export function isProduction(
  env: Pick<Environment, "name">,
  list: readonly Pick<Environment, "name" | "production">[],
): boolean {
  if (list.some((e) => e.production === true)) {
    return list.find((e) => e.name === env.name)?.production === true;
  }
  return list.at(-1)?.name === env.name;
}

/** The production environments of a list, in order (`isProduction`). */
export function productionEnvironments<T extends Pick<Environment, "name" | "production">>(
  list: readonly T[],
): T[] {
  return list.filter((env) => isProduction(env, list));
}

/**
 * True when a manual approval comes before this environment: production always, others when
 * `approvalBefore` is set.
 */
export function needsApproval(
  env: Pick<Environment, "name" | "approvalBefore">,
  list: readonly Pick<Environment, "name" | "production">[],
): boolean {
  return env.approvalBefore === true || isProduction(env, list);
}
