import type { DevopsAccount, EnvironmentConfig } from "@launchway/config";
import { isProduction } from "@launchway/config";

/** The account name of the pipelines account. */
export const DEVOPS = "devops";

/** One account the setup creates stacks in: devops, or one environment. */
export type AccountTarget =
  | {
      readonly kind: "devops";
      readonly name: typeof DEVOPS;
      readonly account: string;
      readonly region: string;
      /** Devops keeps the pipelines: treated like production. */
      readonly production: true;
      readonly settings: DevopsAccount;
    }
  | {
      readonly kind: "environment";
      readonly name: string;
      readonly account: string;
      readonly region: string;
      /** Production (`isProduction`): `production: true`, or the last environment if none is. */
      readonly production: boolean;
      readonly settings: EnvironmentConfig;
    };

/** Devops first, then the environments in deployment order (design.md section 5). */
export function accountTargets(
  list: readonly EnvironmentConfig[],
  devops: DevopsAccount,
): AccountTarget[] {
  return [
    {
      kind: "devops",
      name: DEVOPS,
      account: devops.account,
      region: devops.region,
      production: true,
      settings: devops,
    },
    ...list.map(
      (env): AccountTarget => ({
        kind: "environment",
        name: env.name,
        account: env.account,
        region: env.region,
        production: isProduction(env, list),
        settings: env,
      }),
    ),
  ];
}

/** An environment account (staging, prod…), not devops. */
export type EnvironmentTarget = Extract<AccountTarget, { kind: "environment" }>;
