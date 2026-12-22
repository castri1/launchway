import { addChecks } from "@launchway/cdk-patterns";
import {
  type DevopsAccount,
  deployableEnvironments,
  type Environment,
  firstNotDeployable,
  type PipelinesConfig,
  validateDevops,
  validateEnvironments,
  validatePipelines,
} from "@launchway/config";
import { type DeployUnit, findDeployUnits } from "@launchway/platform-shared";
import { App } from "aws-cdk-lib";
import type { DeployTarget } from "./buildspecs.ts";
import { UnitPipelineStack } from "./pipeline.ts";

/**
 * What the pipelines read from the repository's config. `config` from `@platform/config` is one.
 */
export interface PipelinesAppConfig {
  readonly devops: DevopsAccount;
  /** The environments, in deployment order. */
  readonly environments: readonly Environment[];
  /** The pipelines' settings, such as the default compute. */
  readonly pipelines: PipelinesConfig;
}

export interface PipelinesAppProps {
  /** The repository's config, `config` from `@platform/config`. Tests pass their own. */
  readonly config: PipelinesAppConfig;
  /** The repository root, where the deploy units are found. */
  readonly repoRoot: string;
  /** The app to add the stacks to. Default: a new App. Tests pass their own. */
  readonly app?: App;
  /** Default: `findDeployUnits(repoRoot)`. */
  readonly units?: readonly DeployUnit[];
  /** Where synthesis warnings go. Default: `console.warn`. Tests pass their own. */
  readonly warn?: (message: string) => void;
}

export interface PipelinesApp {
  readonly app: App;
  /** One stack per deploy unit, by unit name. */
  readonly pipelines: ReadonlyMap<string, UnitPipelineStack>;
}

/**
 * The pipelines app (design.md section 6): one `pipeline-<unit>` stack per deploy unit, each with
 * its own artifact bucket, all in the devops account. A project, a domain's `infra/` or a site gets a
 * pipeline by existing (`findDeployUnits`). cdk-nag and the Launchway checks run on synthesis
 * (`addChecks`), and an error fails it.
 *
 * Every pipeline deploys to the environments of the config in order, and stops before the
 * first environment whose account ID is still a placeholder, or that needs approval while its
 * account doesn't have the change-set role yet (`deployableEnvironments`; synthesis then warns,
 * naming `pnpm account:deploy <environment>`). The
 * pipeline of this app (`platform-pipelines`) deploys only to devops: it is how the pipelines
 * update themselves.
 */
export function pipelinesApp(props: PipelinesAppProps): PipelinesApp {
  const { environments, devops, pipelines: settings } = props.config;
  const problems = [
    ...validateEnvironments(environments, devops),
    ...validateDevops(devops),
    ...validatePipelines(settings),
  ];
  if (problems.length > 0) {
    throw new Error(`The account settings are invalid:\n- ${problems.join("\n- ")}`);
  }

  const app = props.app ?? new App();
  addChecks(app);

  const deployable = deployableEnvironments(environments);
  // An environment that needs approval stops the pipelines until its account has the change-set
  // role (platform/config `accountSetupVersion`): Prepare never falls back to the deploy role.
  const stop = firstNotDeployable(environments);
  if (stop?.reason === "account-setup") {
    (props.warn ?? console.warn)(`Pipelines stop before ${stop.environment}. ${stop.message}`);
  }
  const units = props.units ?? findDeployUnits(props.repoRoot);
  const devopsTarget: DeployTarget = {
    name: "devops",
    account: devops.account,
    region: devops.region,
  };

  const pipelines = new Map<string, UnitPipelineStack>();
  for (const unit of units) {
    const ownApp = unit.kind === "pipelines";
    const stack = new UnitPipelineStack(app, {
      unit,
      devops,
      targets: ownApp ? [devopsTarget] : deployable,
      // All of them, so approvals stay where the full list puts them: with prod not yet real,
      // staging is not the last environment and gets no approval of its own.
      environments: ownApp ? [] : environments,
      // The unit's own choice (its package.json) over the repository's default.
      compute: { ...settings.compute, ...unit.compute },
    });
    pipelines.set(unit.name, stack);
  }

  // The pipelines app's own pipeline deploys last. When its own definition changes, CodePipeline
  // cancels its running execution once the deploy action completes, so every other stack must
  // already be deployed by then.
  const own = units.find((unit) => unit.kind === "pipelines");
  const ownStack = own === undefined ? undefined : pipelines.get(own.name);
  if (ownStack !== undefined) {
    for (const stack of pipelines.values()) {
      if (stack !== ownStack) ownStack.addStackDependency(stack);
    }
  }
  return { app, pipelines };
}
