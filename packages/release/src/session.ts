/**
 * Signing in to the devops account for the release commands (`release:status`,
 * `release:approve`): refuse placeholder settings, pick the AWS profile (`resolveProfile`), and
 * check that it signs in to devops. Nothing else is needed: both commands only use the devops
 * account.
 */
import { type DevopsAccount, findPlaceholders } from "@launchway/config";
import {
  type CommandRunner,
  callerIdentity,
  type Prompter,
  resolveProfile,
} from "@launchway/platform-shared";

export interface SessionContext {
  readonly runner: CommandRunner;
  readonly prompter: Prompter;
  readonly devops: DevopsAccount;
  readonly configPath: string;
  readonly choicesPath: string;
  readonly log: (line: string) => void;
}

export interface DevopsSession {
  readonly profile: string;
  /** The caller's ARN, such as `arn:aws:sts::<devops>:assumed-role/<role>/<person>`. */
  readonly arn: string;
}

function placeholderMessage(problems: readonly string[]): string {
  return [
    "the devops account in platform/config/environments.ts is still a placeholder, so there are no pipelines to ask yet:",
    ...problems.map((p) => `  - ${p}`),
    "Once the accounts exist and the config holds their real values, run this again.",
  ].join("\n");
}

export function signInMessage(profile: string): string {
  return `the AWS sign-in for profile ${profile} has expired or is missing. Fix: run \`aws sso login --profile ${profile}\`, then run this again.`;
}

export async function devopsSession(
  ctx: SessionContext,
  profileOption: string | undefined,
): Promise<DevopsSession> {
  const problems = findPlaceholders(ctx.devops);
  if (problems.length > 0) throw new Error(placeholderMessage(problems));

  const profile = await resolveProfile(
    { name: "devops", account: ctx.devops.account, region: ctx.devops.region },
    {
      runner: ctx.runner,
      prompter: ctx.prompter,
      log: ctx.log,
      configPath: ctx.configPath,
      choicesPath: ctx.choicesPath,
    },
    profileOption,
  );
  const identity = await callerIdentity(ctx.runner, profile);
  if (!identity.ok) {
    throw new Error(identity.expired ? signInMessage(profile) : identity.message);
  }
  if (identity.account !== ctx.devops.account) {
    throw new Error(
      `profile ${profile} signs in to account ${identity.account}, not the devops account ${ctx.devops.account}. Fix: pass --profile with a devops profile.`,
    );
  }
  return { profile, arn: identity.arn };
}
