// The shape of docs/catalog/catalog.json. Every fact is derived from the code by
// `pnpm knowledge`; see README.md in this package for where each one comes from.
//
// A fact that exists in only some environments (such as a suppression that only staging has)
// carries `environments`; a fact without it exists in every environment of its project.

export const CATALOG_VERSION = 1;

export interface Catalog {
  readonly $comment: string;
  readonly version: number;
  /** Environment names in deployment order, from the synthesized stacks. */
  readonly environments: string[];
  readonly domains: Domain[];
  readonly projects: Project[];
  readonly libraries: Library[];
  readonly events: EventInfo[];
  /** Producer project → event → consumer project, one entry per subscription. */
  readonly edges: Edge[];
  /** The rules of .github/CODEOWNERS, in file order (the last match wins). */
  readonly codeowners: CodeownersRule[];
  /** Things the generator noticed that look wrong or could not be derived. */
  readonly warnings: string[];
}

export interface Domain {
  readonly name: string;
  readonly folder: string;
  readonly owners: string[];
  readonly projects: string[];
  readonly libraries: string[];
  readonly contracts: Contracts | null;
  /** Agent and human docs in the domain folder, such as AGENTS.md. */
  readonly docs: string[];
  /** `domains/<domain>/infra/flags.json`, where the domain's flags are changed, if it exists. */
  readonly flagsFile: string | null;
  /** The feature flags the domain's infra deploys (AppConfig), sorted by name. */
  readonly flags: Flag[];
  /** Projects with a function that may read the domain's flags (see Project.readsFlags). */
  readonly flagReaders: string[];
}

export interface Flag {
  readonly name: string;
  readonly description: string | null;
  /**
   * Whether the flag is on, per environment, from the hosted configuration each environment's
   * stack deploys. An environment whose stack doesn't have the flag is absent.
   */
  readonly environments: Record<string, boolean>;
}

export interface FlagRead {
  /** The domain whose flags it reads (`?` if the template doesn't tell). */
  readonly domain: string;
  /** Functions allowed to read them (appconfig:GetLatestConfiguration), by construct path. */
  readonly functions: string[];
}

export interface Contracts {
  readonly folder: string;
  readonly events: string[];
  readonly schemas: string[];
  /** Every OpenAPI document in the domain, in contracts or in projects. */
  readonly openapi: string[];
}

export interface Project {
  readonly name: string;
  readonly domain: string;
  readonly folder: string;
  readonly language: "typescript" | "python" | "none";
  readonly owners: string[];
  /** README.md and AGENTS.md files in the project folder. */
  readonly docs: string[];
  /** Nx project names: `app` (absent for a domain's infra) and `infra`. */
  readonly nx: { readonly app?: string; readonly infra?: string };
  readonly stacks: string[];
  readonly apis: Api[];
  readonly routes: Route[];
  readonly publishes: Publication[];
  readonly subscriptions: Subscription[];
  readonly functions: FunctionInfo[];
  readonly stores: Store[];
  readonly alarms: AlarmInfo[];
  readonly suppressions: SuppressionInfo[];
  /** Domains whose feature flags its functions may read; empty when none. */
  readonly readsFlags: FlagRead[];
  /** Workspace Nx projects this project's app or infra depends on. */
  readonly dependsOn: string[];
  /** Workspace Nx projects that depend on this project's app or infra. */
  readonly dependents: string[];
}

export interface Api {
  /** Construct path of the REST API in the stack, such as `Api/Api`. */
  readonly id: string;
  readonly basePath: string | null;
  /** Where the base path comes from. */
  readonly basePathFrom: string;
  readonly openapi: string | null;
  readonly environments?: string[];
}

export interface Route {
  readonly method: string;
  /** Public path on the account's API address: `/<basePath><relative path>`. */
  readonly path: string;
  /** Path relative to the API's base path, as in openapi.yaml. */
  readonly relativePath: string;
  /** API Gateway authorization type, such as `AWS_IAM`, or null if only documented. */
  readonly auth: string | null;
  /** Construct path of the Lambda function behind the route. */
  readonly handler: string | null;
  readonly bodyValidated: boolean;
  readonly operationId: string | null;
  readonly summary: string | null;
  /** True if the route is in the synthesized template, false if only in openapi.yaml. */
  readonly deployed: boolean;
  /** True if the route is in openapi.yaml. */
  readonly documented: boolean;
  readonly environments?: string[];
}

export interface Publication {
  readonly event: string;
  readonly source: string;
  readonly schema: string | null;
}

export interface Subscription {
  /** The subscriber's name on the bus, `<domain>-<project>-<name>`. */
  readonly name: string;
  readonly id: string;
  readonly events: { readonly source: string; readonly detailType: string | null }[];
  readonly target: string | null;
  readonly deadLetterQueue: string | null;
  readonly maxRetryAttempts: number | null;
  readonly environments?: string[];
}

export interface FunctionInfo {
  readonly id: string;
  readonly description: string | null;
  readonly handler: string | null;
  readonly runtime: string | null;
  readonly architecture: string | null;
  readonly memoryMb: number | null;
  readonly timeoutSeconds: number | null;
  readonly inVpc: boolean;
  /** What invokes it: routes (`POST /orders`) and queues (`queue Worker/Queue`). */
  readonly triggers: string[];
  /** The `source` it publishes with, if it may call events:PutEvents on the bus. */
  readonly publishesAs: string | null;
  /** Names of its environment variables (never their values). */
  readonly environmentVariables: string[];
  readonly environments?: string[];
}

export interface Store {
  readonly id: string;
  readonly type: string;
  /** DynamoDB key attributes, such as `orderId (S, HASH)`. */
  readonly keys?: string[];
  /** For a dead-letter queue: what it catches failures of. */
  readonly deadLetterFor?: string[];
  readonly accessedBy: { readonly by: string; readonly access: "read" | "write" | "read-write" }[];
  readonly deletionProtection?: string[];
  readonly pointInTimeRecovery?: string[];
  readonly environments?: string[];
}

export interface AlarmInfo {
  readonly id: string;
  readonly metric: string;
  readonly resource: string | null;
  readonly environments?: string[];
}

export interface SuppressionInfo {
  readonly rule: string;
  /** Construct path of the resource the finding is accepted on (and everything under it). */
  readonly resource: string;
  readonly reason: string;
  /**
   * File of the suppress() call (no line number, so unrelated edits don't change the catalog):
   * repository-relative, or `<package>/<file>` when the call is in an installed package, such as
   * a pattern's own suppression (`@launchway/cdk-patterns/dist/api.js`).
   */
  readonly declaredAt: string | null;
  /** File in the project's own code that led to it, when suppress() is in a pattern. */
  readonly calledFrom: string | null;
  readonly environments?: string[];
}

export interface Library {
  /** Nx project name. */
  readonly name: string;
  readonly folder: string;
  readonly language: "typescript" | "python";
  readonly kind: "lib" | "contracts" | "tool" | "platform";
  /** The domain, or `global` / `platform`. */
  readonly scope: string;
  readonly owners: string[];
  readonly dependents: string[];
}

export interface EventInfo {
  readonly name: string;
  readonly source: string | null;
  /** Domain whose contracts define it (or whose source prefix it has). */
  readonly domain: string | null;
  readonly schema: string | null;
  readonly producers: string[];
  readonly consumers: { readonly project: string; readonly subscription: string }[];
}

export interface Edge {
  readonly producer: string;
  readonly event: string;
  readonly source: string;
  readonly consumer: string;
  readonly subscription: string;
}

export interface CodeownersRule {
  readonly pattern: string;
  readonly owners: string[];
}
