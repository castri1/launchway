import { type Environment, isProduction } from "@launchway/config";
import {
  App,
  AspectPriority,
  Aspects,
  Stack,
  type StackProps,
  Tags,
  Validations,
} from "aws-cdk-lib";
import { AwsSolutionsChecks } from "cdk-nag";
import type { Construct, IConstruct } from "constructs";
import { FailOnErrors, LaunchwayChecks, MarkChecked, SecureDefaults } from "./checks.ts";
import { SuppressionChecks } from "./suppress.ts";

/** Environment variable that limits synthesis to one environment, such as `staging`. */
export const ENVIRONMENT_VARIABLE = "LAUNCHWAY_ENVIRONMENT";
/** CDK context key with the same effect: `cdk synth -c environment=staging`. */
export const ENVIRONMENT_CONTEXT = "environment";

const NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

/**
 * The project name of a domain's own infrastructure (`domains/<domain>/infra`), so its stacks are
 * named `<domain>-infra-<environment>`. No project under `projects/` may use it.
 */
export const DOMAIN_INFRA_PROJECT = "infra";

export interface ProjectStackProps extends StackProps {
  readonly domain: string;
  readonly project: string;
  readonly environment: Environment;
  readonly production: boolean;
  /** True for the stack of a domain's own infrastructure (`domains/<domain>/infra`). */
  readonly domainInfra?: boolean;
  /** Every environment name of the app, in order. Default: this stack's environment only. */
  readonly environmentNames?: readonly string[];
}

/**
 * One project's stack in one environment, named `<domain>-<project>-<environment>`. The
 * patterns read the domain, project and environment settings from it.
 */
export class ProjectStack extends Stack {
  /** Returns the ProjectStack a construct belongs to, or throws if it is not in one. */
  static override of(scope: IConstruct): ProjectStack {
    const stack = Stack.of(scope);
    if (!(stack instanceof ProjectStack)) {
      throw new Error(
        `${scope.node.path} is not inside a ProjectStack. Create the stacks with launchwayApp() from @launchway/cdk-patterns.`,
      );
    }
    return stack;
  }

  readonly domain: string;
  readonly project: string;
  /** The environment's settings, from the repository's config (platform/config/environments.ts). */
  readonly config: Environment;
  /**
   * True for production, which serves real users (`isProduction`: `production: true`, or the
   * last environment when none is marked).
   */
  readonly production: boolean;
  /**
   * True for the stack of a domain's own infrastructure (`domains/<domain>/infra`, created with
   * `launchwayDomainApp()`), whose `project` is `infra`.
   */
  readonly domainInfra: boolean;
  /**
   * The names of every environment in platform/config/environments.ts, in deployment order,
   * even when synthesis is limited to one.
   */
  readonly environmentNames: readonly string[];

  constructor(scope: Construct, id: string, props: ProjectStackProps) {
    super(scope, id, props);
    this.domain = props.domain;
    this.project = props.project;
    this.config = props.environment;
    this.production = props.production;
    this.domainInfra = props.domainInfra ?? false;
    this.environmentNames = props.environmentNames ?? [props.environment.name];
  }

  /** The `source` this project's events carry: `<domain>.<project>`. */
  get eventSource(): string {
    return `${this.domain}.${this.project}`;
  }
}

/**
 * What the patterns read from the repository's config: the environments, in deployment order.
 * `config` from `@platform/config` is one.
 */
export interface LaunchwayAppConfig {
  readonly environments: readonly Environment[];
}

export interface LaunchwayAppProps {
  /**
   * The repository's config, `config` from `@platform/config`: one stack is created per
   * environment, with its account and region. Tests pass their own.
   */
  readonly config: LaunchwayAppConfig;
  /** The business domain, such as `orders`. */
  readonly domain: string;
  /** The project inside the domain, such as `orders-api`. */
  readonly project: string;
  /** Adds the project's resources to one environment's stack. Called once per environment. */
  readonly build: (stack: ProjectStack) => void;
  /**
   * Synthesizes only this environment. Defaults to the `LAUNCHWAY_ENVIRONMENT` environment
   * variable, then the `environment` CDK context, then every environment.
   */
  readonly only?: string;
  /** The app to add the stacks to. Default: a new App. Tests pass their own. */
  readonly app?: App;
}

export interface LaunchwayApp {
  readonly app: App;
  /** The stacks created, in deployment order. */
  readonly stacks: ProjectStack[];
}

const CHECKS_ADDED = Symbol.for("@launchway/cdk-patterns.checks");

/**
 * Creates the CDK app for a project: one stack per environment of `config`, in deployment order,
 * with the environment's account and region. Every resource is tagged with `domain`,
 * `project` and `environment`. `cdk-nag`'s AWS Solutions rules and the Launchway checks run on
 * synthesis, and an error fails it; accept a finding only with `suppress()`.
 *
 * @example
 * // domains/orders/projects/orders-api/infra/main.ts
 * import { config } from "@platform/config";
 * launchwayApp({
 *   config,
 *   domain: "orders",
 *   project: "orders-api",
 *   build: (stack) => {
 *     const api = new ProjectApi(stack, "Api", { basePath: "orders" });
 *     // …
 *   },
 * });
 */
export function launchwayApp(props: LaunchwayAppProps): LaunchwayApp {
  if (props.project === DOMAIN_INFRA_PROJECT) {
    throw new Error(
      `launchwayApp(): project "${DOMAIN_INFRA_PROJECT}" is reserved for the domain's own infrastructure (domains/${props.domain}/infra), which uses launchwayDomainApp(). Rename the project.`,
    );
  }
  return createApp(props, false);
}

export type LaunchwayDomainAppProps = Omit<LaunchwayAppProps, "project">;

/**
 * Creates the CDK app for a domain's own infrastructure (`domains/<domain>/infra`): resources
 * the whole domain shares, such as its feature flags (`DomainFlags`). The same as
 * `launchwayApp()`, with the project `infra`: stacks are named `<domain>-infra-<environment>` and
 * tagged `project=infra`.
 *
 * @example
 * // domains/orders/infra/main.ts
 * import { config } from "@platform/config";
 * launchwayDomainApp({
 *   config,
 *   domain: "orders",
 *   build: (stack) => {
 *     new DomainFlags(stack, "Flags", { file: join(import.meta.dirname, "flags.json") });
 *   },
 * });
 */
export function launchwayDomainApp(props: LaunchwayDomainAppProps): LaunchwayApp {
  return createApp({ ...props, project: DOMAIN_INFRA_PROJECT }, true);
}

function createApp(props: LaunchwayAppProps, domainInfra: boolean): LaunchwayApp {
  for (const [label, value] of [
    ["domain", props.domain],
    ["project", props.project],
  ] as const) {
    if (!NAME.test(value)) {
      throw new Error(
        `launchwayApp(): ${label} "${value}" must be kebab-case: lowercase letters and digits separated by single dashes.`,
      );
    }
  }
  const app = props.app ?? new App();
  addChecks(app);

  const list = props.config.environments;
  const only =
    props.only ??
    process.env[ENVIRONMENT_VARIABLE] ??
    (app.node.tryGetContext(ENVIRONMENT_CONTEXT) as string | undefined);
  if (only !== undefined && !list.some((e) => e.name === only)) {
    throw new Error(
      `Unknown environment "${only}" (from ${ENVIRONMENT_VARIABLE} or -c ${ENVIRONMENT_CONTEXT}=…). Valid names: ${list.map((e) => e.name).join(", ")}.`,
    );
  }

  const stacks: ProjectStack[] = [];
  for (const environment of list) {
    if (only !== undefined && environment.name !== only) continue;
    const production = isProduction(environment, list);
    const stack = new ProjectStack(app, `${props.domain}-${props.project}-${environment.name}`, {
      domain: props.domain,
      project: props.project,
      environment,
      production,
      domainInfra,
      environmentNames: list.map((e) => e.name),
      env: { account: environment.account, region: environment.region },
      description: `${props.domain}/${props.project} in ${environment.name}`,
      terminationProtection: production,
    });
    Tags.of(stack).add("domain", props.domain);
    Tags.of(stack).add("project", props.project);
    Tags.of(stack).add("environment", environment.name);
    Aspects.of(stack).add(new SecureDefaults({ production }), {
      priority: AspectPriority.MUTATING,
    });
    props.build(stack);
    stacks.push(stack);
  }
  return { app, stacks };
}

/**
 * Registers cdk-nag's AWS Solutions rules and the Launchway checks on an app, once, and a check
 * that fails synthesis on any suppression of them that `suppress()` did not write. All three are
 * validation plugins, so they read the construct tree at the same time, after every construct
 * validation: an acknowledgement added inside `node.addValidation()` is checked too.
 *
 * Every template of the app is marked as checked (`Metadata` key `Launchway::Checks`), and
 * `pnpm check:templates` fails on a synthesized template without the mark: an app built with
 * `new App()` instead of `launchwayApp()` would otherwise skip cdk-nag unnoticed.
 */
export function addChecks(app: App): void {
  const marked = app as App & { [CHECKS_ADDED]?: boolean };
  if (marked[CHECKS_ADDED]) return;
  marked[CHECKS_ADDED] = true;
  Validations.of(app).addPlugins(
    new SuppressionChecks(),
    new FailOnErrors(new AwsSolutionsChecks(app, { verbose: true })),
    new FailOnErrors(new LaunchwayChecks(app, { verbose: true })),
  );
  Aspects.of(app).add(new MarkChecked(), { priority: AspectPriority.MUTATING });
}
