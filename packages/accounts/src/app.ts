import { addChecks } from "@launchway/cdk-patterns";
import {
  type DevopsAccount,
  type EnvironmentConfig,
  validateAccountSetup,
} from "@launchway/config";
import { App } from "aws-cdk-lib";
import { AlertsStack } from "./alerts.ts";
import { ApiStack } from "./api.ts";
import { BaselineStack } from "./baseline.ts";
import { ChangeSetsStack } from "./change-sets.ts";
import { DevopsStack } from "./devops.ts";
import { EventsStack } from "./events.ts";
import { FrontendsStack } from "./frontends.ts";
import { NetworkStack } from "./network.ts";
import type { PlatformStack } from "./platform-stack.ts";
import { CloudTrailStack } from "./security/cloudtrail.ts";
import { GuardDutyStack } from "./security/guardduty.ts";
import { InspectorStack } from "./security/inspector.ts";
import { SecurityHubStack } from "./security/security-hub.ts";
import { WafStack } from "./security/waf.ts";
import { type AccountTarget, accountTargets } from "./targets.ts";

/** Environment variable that limits synthesis to one account, such as `staging` or `devops`. */
export const ACCOUNT_VARIABLE = "LAUNCHWAY_ACCOUNT";
/** CDK context key with the same effect, which wins over the variable: `-c account=staging`. */
export const ACCOUNT_CONTEXT = "account";

/**
 * What the account setup reads from the repository's config. `config` from `@platform/config` is
 * one.
 */
export interface AccountsAppConfig {
  readonly devops: DevopsAccount;
  /** The environments, in deployment order. */
  readonly environments: readonly EnvironmentConfig[];
}

export interface AccountsAppProps {
  /** The repository's config, `config` from `@platform/config`. Tests pass their own. */
  readonly config: AccountsAppConfig;
  /** The app to add the stacks to. Default: a new App. Tests pass their own. */
  readonly app?: App;
  /**
   * Synthesizes only this account. Default: the `account` CDK context, then the
   * `LAUNCHWAY_ACCOUNT` environment variable, then every account.
   */
  readonly only?: string;
}

export interface AccountsApp {
  readonly app: App;
  /** Every stack created, devops first, then the environments in deployment order. */
  readonly stacks: PlatformStack[];
}

/**
 * The account setup app (design.md section 5): for each account, the stacks its settings call
 * for. cdk-nag and the Launchway checks run on synthesis (`addChecks`), and an error fails it.
 */
export function accountsApp(props: AccountsAppProps): AccountsApp {
  const { environments: list, devops } = props.config;
  const problems = validateAccountSetup(list, devops);
  if (problems.length > 0) {
    throw new Error(`The account settings are invalid:\n- ${problems.join("\n- ")}`);
  }

  const app = props.app ?? new App();
  addChecks(app);

  const targets = accountTargets(list, devops);
  const only =
    props.only ??
    (app.node.tryGetContext(ACCOUNT_CONTEXT) as string | undefined) ??
    process.env[ACCOUNT_VARIABLE];
  if (only !== undefined && only !== "" && !targets.some((t) => t.name === only)) {
    throw new Error(
      `Unknown account "${only}" (from -c ${ACCOUNT_CONTEXT}=… or ${ACCOUNT_VARIABLE}). Valid names: ${targets.map((t) => t.name).join(", ")}.`,
    );
  }

  const stacks: PlatformStack[] = [];
  for (const target of targets) {
    if (only !== undefined && only !== "" && target.name !== only) continue;
    stacks.push(...accountStacks(app, target, devops));
  }
  return { app, stacks };
}

/** The stacks of one account, in the order they are listed and deployed. */
function accountStacks(app: App, target: AccountTarget, devops: DevopsAccount): PlatformStack[] {
  const security = target.settings.security;
  if (security.orgPolicies) {
    throw new Error(
      `${target.name}: security.orgPolicies is on, but organization policies live in the AWS Organizations management account, not in ${target.name}; the account setup doesn't create them. Turn it off here; that module has its own step (design.md section 5, "Security controls").`,
    );
  }

  const stacks: PlatformStack[] = [new BaselineStack(app, target), new AlertsStack(app, target)];
  if (target.kind === "devops") {
    stacks.push(new DevopsStack(app, target));
  } else {
    stacks.push(
      new NetworkStack(app, target),
      new EventsStack(app, target),
      new ApiStack(app, target),
      new FrontendsStack(app, target),
      new ChangeSetsStack(app, target, devops),
    );
    if (security.waf !== "off") stacks.push(new WafStack(app, target, security.waf));
  }
  if (security.cloudTrail) stacks.push(new CloudTrailStack(app, target));
  if (security.guardDuty) stacks.push(new GuardDutyStack(app, target));
  if (security.securityHub) stacks.push(new SecurityHubStack(app, target));
  if (security.inspector) stacks.push(new InspectorStack(app, target));
  return stacks;
}
