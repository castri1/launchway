/**
 * The answers `create-launchway` collects, and the config they become.
 *
 * This is the contract between `create-launchway` (which asks the questions, or reads them from
 * flags or an answers file) and the `@launchway/nx:preset` generator (which writes the new
 * repository, with `platform/config/environments.ts` rendered from `configFromAnswers()`). Only
 * what differs between repositories is asked; everything else gets the defaults below, which are
 * the cheapest safe ones: nothing with a fixed monthly cost is on (AGENTS.md, hard rule 2).
 *
 * AWS profiles are not answers: they are personal and stay on the machine
 * (`.launchway/profiles.local.json`, design.md section 5, "Finding AWS profiles").
 */
import { validateAccountSetup } from "./index.ts";
import type {
  DevopsAccount,
  EnvironmentConfig,
  LaunchwayConfig,
  NatMode,
  SecuritySwitches,
} from "./types.ts";

/** One environment, in deployment order. */
export interface EnvironmentAnswers {
  /** Lowercase name, such as `staging`. */
  readonly name: string;
  /**
   * Whether this environment is production. When no environment says so, the one named `prod`
   * or `production` is, else the last one (`defaultProduction`).
   */
  readonly production?: boolean;
  /** Whether a person approves each deploy to this environment. Production always needs one. */
  readonly approvalBefore?: boolean;
  /**
   * The 12-digit account ID, or undefined for an account set up later: it gets a placeholder
   * (`placeholderAccountId`), and the pipelines stop before it until the real ID is filled in.
   */
  readonly account?: string;
  /** Where the account's alerts and budget emails go: a role address, not a person's. */
  readonly alertEmail: string;
  /** The monthly budget in US dollars. Default 50. Budgets are free (two per account). */
  readonly budgetUsd?: number;
}

/** Everything `create-launchway` asks. JSON-serializable: it is also the `--answers` file. */
export interface LaunchwayAnswers {
  /** The repository's name: lowercase letters, digits and dashes, such as `acme-platform`. */
  readonly name: string;
  /** The AWS region of every account, such as `us-east-1`. */
  readonly region: string;
  /** The GitHub repository that will hold the code (its `main` branch feeds the pipelines). */
  readonly github: {
    readonly owner: string;
    readonly repo: string;
    /** The numeric IDs, when known (`gh api`); see `GitHubRepository.ids`. */
    readonly ids?: { readonly owner: number; readonly repo: number };
  };
  /** The devops account, which holds every pipeline. */
  readonly devops: {
    /** The 12-digit account ID, or undefined for an account set up later. */
    readonly account?: string;
    readonly alertEmail: string;
    /** The monthly budget in US dollars. Default 20. */
    readonly budgetUsd?: number;
  };
  /** The environments in deployment order, such as staging then prod. At least one. */
  readonly environments: readonly EnvironmentAnswers[];
  /**
   * GitHub handles of the platform owners, for `.github/CODEOWNERS`, such as `@acme/platform` or
   * `@jane`. At least one.
   */
  readonly codeowners: readonly string[];
  /** Whether to add the orders toy example (design.md section 8). Default false. */
  readonly example?: boolean;
}

/** Default monthly budgets in US dollars. */
export const DEFAULT_BUDGET_USD = { devops: 20, environment: 50 } as const;

const REPO_NAME = /^[a-z][a-z0-9-]{0,213}$/;
const CODEOWNER = /^@[A-Za-z0-9](-?[A-Za-z0-9]){0,38}(\/[A-Za-z0-9._-]+)?$/;

const NAT: NatMode = "none";

const SECURITY_OFF: SecuritySwitches = {
  waf: "off",
  cloudTrail: false,
  guardDuty: false,
  securityHub: false,
  inspector: false,
  orgPolicies: false,
};

/** How many accounts can be left without an ID: devops and the first two environments. */
export const PLACEHOLDER_COUNT = 3;

/**
 * The placeholder account ID for the account at `index` (0 for devops, then each environment):
 * 111111111111, 222222222222 or 333333333333. Pipelines and the account setup refuse
 * placeholders. Beyond the third account an ID is required (`validateAnswers` says so).
 */
export function placeholderAccountId(index: number): string {
  if (!Number.isInteger(index) || index < 0 || index >= PLACEHOLDER_COUNT) {
    throw new Error(
      `Only devops and the first two environments may be left without an account ID; account ${index + 1} needs its real 12-digit ID.`,
    );
  }
  return String(index + 1).repeat(12);
}

/**
 * The environment that is production when the answers don't say: the one named `prod` or
 * `production`, else the last one, which is what `isProduction` falls back to. Undefined when
 * both names are there: then the answers must say which (`production`).
 */
export function defaultProduction(
  environments: readonly { readonly name: string }[],
): string | undefined {
  const named = environments.filter((env) => env.name === "prod" || env.name === "production");
  if (named.length > 1) return undefined;
  return named[0]?.name ?? environments.at(-1)?.name;
}

/** The names of the production environments of the answers: those marked, else `defaultProduction`. */
export function productionOf(environments: readonly EnvironmentAnswers[]): string[] {
  const marked = environments.filter((env) => env.production === true).map((env) => env.name);
  if (marked.length > 0) return marked;
  const fallback = defaultProduction(environments);
  return fallback === undefined ? [] : [fallback];
}

/**
 * The repository's config, from the answers. Environment `i` (0-based) gets the address range
 * `10.<10 × (i + 1)>.0.0/16`; production (`productionOf`) gets `production: true` and
 * `approvalBefore: true` (production always has an approval; writing both keeps it if one is
 * lost), and the other environments chosen get `approvalBefore`; NAT
 * `none`, every security module off, project APIs without WAF or domain, event retention 1 day,
 * and no `accountSetupVersion` (the pipelines stop before an approval environment until a
 * person has deployed the account setup and raised it).
 */
export function configFromAnswers(answers: LaunchwayAnswers): LaunchwayConfig {
  const devops: DevopsAccount = {
    account: answers.devops.account ?? placeholderAccountId(0),
    region: answers.region,
    budget: {
      monthlyUsd: answers.devops.budgetUsd ?? DEFAULT_BUDGET_USD.devops,
      email: answers.devops.alertEmail,
    },
    alertEmail: answers.devops.alertEmail,
    github: {
      owner: answers.github.owner,
      repo: answers.github.repo,
      ...(answers.github.ids === undefined ? {} : { ids: answers.github.ids }),
    },
    security: SECURITY_OFF,
  };
  const production = new Set(productionOf(answers.environments));
  const environments: EnvironmentConfig[] = answers.environments.map((env, i) => ({
    name: env.name,
    account: env.account ?? placeholderAccountId(i + 1),
    region: answers.region,
    cidr: `10.${10 * (i + 1)}.0.0/16`,
    nat: NAT,
    security: SECURITY_OFF,
    projectApis: { attachWaf: false, mapToDomain: false },
    // Production gets approvalBefore too: if `production` were ever lost, it would still keep its
    // approval.
    ...(production.has(env.name) ? { production: true as const } : {}),
    ...(production.has(env.name) || env.approvalBefore === true ? { approvalBefore: true } : {}),
    budget: { monthlyUsd: env.budgetUsd ?? DEFAULT_BUDGET_USD.environment, email: env.alertEmail },
    alertEmail: env.alertEmail,
    events: { retentionDays: 1 },
  }));
  return {
    devops,
    environments,
    pipelines: { compute: { build: "arm-small", deploy: "microvm-512mb" } },
  };
}

/**
 * Everything wrong with the answers, as sentences that say how to fix each; empty when they are
 * usable. Checks the repository-level answers here and the resulting config with the same
 * validation the repository runs (`validateAccountSetup`).
 */
export function validateAnswers(answers: LaunchwayAnswers): string[] {
  const problems: string[] = [];
  if (!REPO_NAME.test(answers.name ?? "")) {
    problems.push(
      `The name "${answers.name}" must be lowercase letters, digits and dashes, starting with a letter.`,
    );
  }
  if (!Array.isArray(answers.environments) || answers.environments.length === 0) {
    problems.push("Give at least one environment, such as staging and prod.");
    return problems;
  }
  if (answers.environments.length > 8) {
    problems.push("Launchway supports at most 8 environments.");
    return problems;
  }
  if (!Array.isArray(answers.codeowners) || answers.codeowners.length === 0) {
    problems.push("Give at least one code owner, such as @your-org/platform or @your-user.");
  }
  for (const owner of answers.codeowners ?? []) {
    if (!CODEOWNER.test(owner)) {
      problems.push(
        `The code owner "${owner}" must be a GitHub handle such as @your-user or @your-org/your-team.`,
      );
    }
  }
  for (const [label, budget] of [
    ["devops", answers.devops?.budgetUsd],
    ...answers.environments.map((env) => [env.name, env.budgetUsd] as const),
  ] as const) {
    if (budget !== undefined && !(Number.isFinite(budget) && budget > 0)) {
      problems.push(`The budget of ${label} must be a positive number of US dollars.`);
    }
  }
  for (const env of answers.environments) {
    for (const field of ["production", "approvalBefore"] as const) {
      const value: unknown = env[field];
      if (value !== undefined && typeof value !== "boolean") {
        problems.push(`Environment "${env.name}": ${field} must be true or false.`);
      }
    }
  }
  if (
    !answers.environments.some((env) => env.production === true) &&
    defaultProduction(answers.environments) === undefined
  ) {
    problems.push(
      'Both "prod" and "production" are environments: say which one is production (--production <environment>, or production: true in the answers file).',
    );
  }
  const missingIds = answers.environments.filter(
    (env, i) => env.account === undefined && i + 1 >= PLACEHOLDER_COUNT,
  );
  for (const env of missingIds) {
    problems.push(
      `Environment "${env.name}": give its 12-digit account ID. Only devops and the first two environments may be left for later.`,
    );
  }
  if (missingIds.length > 0) return problems;
  const config = configFromAnswers(answers);
  problems.push(...validateAccountSetup(config.environments, config.devops));
  return problems;
}
