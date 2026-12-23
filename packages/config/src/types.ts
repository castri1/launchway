// The types of a Launchway repository's config: its accounts, environments and pipelines
// (design.md section 5, "Environments"). A repository's values live in its
// platform/config/environments.ts, passed to `defineConfig()`.
//
// Changing a NAT mode or a security switch adds a fixed monthly cost: it needs the platform
// owners' approval (AGENTS.md, hard rule 2; design.md section 5, "What costs money").

/** NAT for the private subnets. `none` costs nothing; `single` about $33 and `regional` about $99 a month. */
export type NatMode = "none" | "single" | "regional";

/** WAF rules for the account's APIs and sites. Anything but `off` has a monthly cost. */
export type WafMode = "off" | "standard" | "strict";

/** Optional security modules (design.md section 5, "Security controls"). All start off. */
export interface SecuritySwitches {
  readonly waf: WafMode;
  readonly cloudTrail: boolean;
  readonly guardDuty: boolean;
  readonly securityHub: boolean;
  readonly inspector: boolean;
  readonly orgPolicies: boolean;
}

/**
 * What every project's REST API does in an environment (design.md section 5, "Entry points").
 * These switches are separate from the account resources they use, because the account setup
 * is deployed by a person while projects deploy through their pipelines: a project can only
 * attach to the web ACL or map itself on the API domain after the account stack that publishes
 * them is deployed. So each is a second pull request:
 *
 * 1. Turn on `security.waf` (or set `dnsDomain`), merge, and `pnpm account:deploy <env>`.
 * 2. In a later pull request, turn on `attachWaf` (or `mapToDomain`). Every project's pipeline
 *    then attaches its API.
 *
 * Turning off goes the other way: these switches first, the account resource after the
 * projects have deployed.
 */
export interface ProjectApiSwitches {
  /**
   * Attaches every project's API to the account's web ACL (`/platform/waf/api-acl-arn`).
   * Needs `security.waf` other than `off`, already deployed. Default: false.
   */
  readonly attachWaf?: boolean;
  /**
   * Maps every project's API on `api.<dnsDomain>` (`/platform/api/domain-name`) at its base
   * path. Needs `dnsDomain`, already deployed. Default: false.
   */
  readonly mapToDomain?: boolean;
}

export interface Account {
  /** The 12-digit AWS account ID. */
  readonly account: string;
  /** The AWS region, such as `us-east-1`. */
  readonly region: string;
}

/** A monthly cost budget with email alerts at 80% of actual and 100% of forecast spend. Free for the first two budgets per account. */
export interface Budget {
  /** The monthly amount in US dollars, such as `50`. */
  readonly monthlyUsd: number;
  /** Where the budget alerts go: a role address, such as `aws-billing@example.com`. */
  readonly email: string;
}

/** What the account setup (`platform/accounts`) needs in every account, devops included. */
export interface AccountSetup {
  readonly budget: Budget;
  /** Subscribed by email to the account's alerts topic: a role address, not a person's. */
  readonly alertEmail: string;
}

/** The GitHub repository whose `main` branch may assume the devops role and feed the pipelines. */
export interface GitHubRepository {
  readonly owner: string;
  readonly repo: string;
  /**
   * The numeric IDs of the owner and the repository, for repositories whose OIDC tokens use
   * GitHub's immutable subject, `repo:<owner>@<owner id>/<repo>@<repo id>:ref:...`. Newer
   * repositories do. Check with `gh api repos/<owner>/<repo>/actions/oidc/customization/sub`:
   * when `use_immutable_subject` is true, `sub_claim_prefix` holds both IDs. Unset: the subject is
   * `repo:<owner>/<repo>:ref:...`. The IDs also keep the role from trusting a repository someone
   * re-creates under the same name.
   */
  readonly ids?: { readonly owner: number; readonly repo: number };
}

/**
 * The compute a pipeline step runs on, in CodeBuild (platform/pipelines/README.md, "Compute"):
 *
 * - `arm-small`: EC2, ARM (Graviton) small, 2 vCPUs and 4 GiB. $0.0034 a minute, billed by the
 *   minute rounded up; 100 free minutes a month.
 * - `microvm-<size>`: Lambda MicroVM, named after its base memory (512 MB, 1, 2, 4 or 8 GB; the
 *   base vCPUs are a quarter of the GiB, so 0.25 to 4). Billed by the second, at least 60 seconds,
 *   for the base the whole step and for up to 4 times the base only while the step uses it; no
 *   free tier.
 */
export type PipelineCompute =
  "arm-small" | "microvm-512mb" | "microvm-1gb" | "microvm-2gb" | "microvm-4gb" | "microvm-8gb";

/** The compute of each kind of pipeline step. */
export interface PipelineComputeChoice {
  /** The Build action: checks, synthesis and packaging. CPU-bound. */
  readonly build: PipelineCompute;
  /** Every action that deploys to an environment: Deploy, and Prepare where there is an approval. */
  readonly deploy: PipelineCompute;
}

/** Settings of every pipeline (platform/pipelines). */
export interface PipelinesConfig {
  /**
   * The repository's default compute. A deploy unit overrides it in its own package.json, under
   * `"launchway": { "compute": { "build"?: …, "deploy"?: … } }`.
   */
  readonly compute: PipelineComputeChoice;
}

/** The pipelines account (design.md section 5, "What each account gets"). */
export interface DevopsAccount extends Account, AccountSetup {
  readonly github: GitHubRepository;
  /** Optional security modules for devops. `waf` must stay `off`: devops serves no API. */
  readonly security: SecuritySwitches;
}

export interface Environment extends Account {
  /** Lowercase name used in stack names and tags, such as `staging`. */
  readonly name: string;
  /** The VPC address range, a /16 such as `10.10.0.0/16`. Ranges must not overlap. */
  readonly cidr: string;
  readonly nat: NatMode;
  readonly security: SecuritySwitches;
  /**
   * Adds a manual approval before this environment in every pipeline. Production always gets
   * one, whatever this says.
   */
  readonly approvalBefore?: boolean;
  /**
   * Marks an environment that serves real users: it always gets an approval before it, and the
   * patterns give its resources deletion protection and backups. Several environments can set
   * it, and environments may come after it (such as `dr`). When no environment sets it, the last
   * environment is production, and no environment named `prod` or `production` may come before
   * the last one.
   */
  readonly production?: true;
  /**
   * The version of the account setup (platform/accounts) a person has deployed to this account
   * with `pnpm account:deploy <name>`. Raise it in a pull request after that deploy; the
   * pipelines rely on what each version adds (`accountSetupVersions` in platform/config):
   *
   * - 1: the change-set role `platform-change-sets`, which the Prepare step of an environment
   *   that needs approval uses instead of the CDK deploy role.
   *
   * Unset means 0. Pipelines stop before an environment that needs approval while this is
   * below 1, as they do before an account that doesn't exist yet.
   */
  readonly accountSetupVersion?: number;
  /**
   * The environment's DNS domain, such as `staging.example.com` or `example.com`. The account's
   * public API address is `api.<dnsDomain>`. Unset until a domain is chosen. Setting it only
   * creates the domain in the account setup; projects map themselves to it once
   * `projectApis.mapToDomain` is turned on, in a later pull request. Needs `hostedZoneId`.
   */
  readonly dnsDomain?: string;
  /**
   * The ID of an existing Route 53 public hosted zone, in this environment's account, that holds
   * `api.<dnsDomain>`, such as `Z0123456789ABCDEFGHIJ`. The account setup never creates a zone
   * ($0.50 a month, and the domain is the company's): a person creates and delegates it.
   */
  readonly hostedZoneId?: string;
  /**
   * Whether project APIs use the WAF and the API domain of the account. Off until the account
   * stacks that create them are deployed; see `ProjectApiSwitches` for the order.
   */
  readonly projectApis?: ProjectApiSwitches;
  /** Browser origins allowed to call the account's APIs (CORS), such as `https://backoffice.example.com`. */
  readonly allowedOrigins?: readonly string[];
}

/**
 * An environment with everything the account setup needs. A repository's `environments` is a
 * list of these; the patterns only need `Environment`.
 */
export interface EnvironmentConfig extends Environment, AccountSetup {
  /** The shared `platform` event bus (design.md section 5, "Events between projects"). */
  readonly events: {
    /**
     * Days the bus keeps events for replay, 1 to 365. 1 (24 hours) is included in the price;
     * longer adds a small storage cost and needs approval.
     */
    readonly retentionDays: number;
  };
  /**
   * The three Availability Zones of the VPC, in order. Default: `<region>a`, `<region>b`,
   * `<region>c`. Changing them replaces subnets: the address plan test pins them.
   */
  readonly availabilityZones?: readonly string[];
}

/**
 * A repository's whole config: what `defineConfig()` takes and returns, and what
 * `loadRepoConfig()` reads from `platform/config/index.ts`.
 */
export interface LaunchwayConfig {
  /** The account that holds every pipeline. It is not an environment: nothing of a project runs there. */
  readonly devops: DevopsAccount;
  /** The environments in deployment order. A change reaches them one after another. */
  readonly environments: readonly EnvironmentConfig[];
  /** Every pipeline's settings, such as the default compute. */
  readonly pipelines: PipelinesConfig;
}
