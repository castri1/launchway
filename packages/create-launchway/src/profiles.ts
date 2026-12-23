/**
 * The AWS profiles of `~/.aws/config` as create-launchway offers them: the likely profile of each
 * account first, and which profiles one `aws sso login` signs in again. Only the config file is
 * read (`parseAwsConfig`): never credentials or caches.
 */
import type { Profile } from "@launchway/platform-shared";

/** Other names an account's profile often goes by. */
const ALIASES: Readonly<Record<string, readonly string[]>> = {
  devops: ["devops", "pipelines", "cicd", "tooling", "deploy"],
  prod: ["prod", "production", "prd", "live"],
  production: ["production", "prod", "prd"],
  staging: ["staging", "stage", "stg"],
  dev: ["dev", "development", "develop"],
  qa: ["qa", "test", "testing"],
  test: ["test", "testing", "qa"],
};

const words = (name: string) =>
  name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

/**
 * How well a profile name matches an account: 0 when one of its words is the account's name or
 * an alias (`acme-prod`, `prod_admin`), 1 when the name only contains it (`acmeprod`), 2 otherwise.
 * A name that matches another account by its words (`acme-devops` for `dev`) is not a match.
 */
export function matchLevel(
  profileName: string,
  account: string,
  otherAccounts: readonly string[],
): 0 | 1 | 2 {
  const names = ALIASES[account] ?? [account];
  const parts = words(profileName);
  if (parts.some((part) => names.includes(part))) return 0;
  const otherMatch = otherAccounts.some((other) =>
    parts.some((part) => (ALIASES[other] ?? [other]).includes(part)),
  );
  const lower = profileName.toLowerCase();
  if (!otherMatch && names.some((name) => lower.includes(name))) return 1;
  return 2;
}

/**
 * The profiles to offer for `account`, likely ones first (in file order within each level), and
 * whether the first one is a likely match. `taken` profiles (chosen for another account, or of an
 * account already chosen) are left out.
 */
export function rankProfiles(
  profiles: readonly Profile[],
  account: string,
  otherAccounts: readonly string[],
  taken: (profile: Profile) => boolean,
): { ranked: Profile[]; likely: Profile | undefined } {
  const scored = profiles
    .filter((profile) => !taken(profile))
    .map((profile, order) => ({
      profile,
      order,
      level: matchLevel(profile.name, account, otherAccounts),
    }))
    .sort((a, b) => a.level - b.level || a.order - b.order);
  const first = scored[0];
  return {
    ranked: scored.map((entry) => entry.profile),
    likely: first !== undefined && first.level < 2 ? first.profile : undefined,
  };
}

/** What the account list shows for a profile's account. */
export const UNKNOWN_ACCOUNT = "account ID unknown until sign-in";

/** The profile's name, padded to `width`, and its account ID. */
export function profileLabel(profile: Profile, width: number): string {
  return `${profile.name.padEnd(width)}  ${profile.account ?? UNKNOWN_ACCOUNT}`;
}

/**
 * The profile that holds a profile's sign-in: itself, or the end of its `source_profile` chain
 * (a role profile signs in through its source).
 */
export function signInProfile(profile: string, profiles: readonly Profile[]): Profile | undefined {
  const byName = new Map(profiles.map((p) => [p.name, p]));
  let current = byName.get(profile);
  for (let hops = 0; current?.sourceProfile !== undefined && hops < 10; hops++) {
    const next = byName.get(current.sourceProfile);
    if (next === undefined || next === current) break;
    current = next;
  }
  return current;
}

export interface LoginGroup {
  /** The command that signs in again. */
  readonly command: string;
  /** The profiles it signs in again, as given. */
  readonly profiles: readonly string[];
  /** The `[sso-session …]` they share, when the config file says so. */
  readonly ssoSession?: string;
}

/**
 * The `aws sso login` commands that sign `expired` profiles in again: one per sign-in session
 * when the config file shows profiles share one (`sso_session`, directly or through
 * `source_profile`), otherwise one per profile that holds the sign-in.
 */
export function loginGroups(
  expired: readonly string[],
  profiles: readonly Profile[],
): LoginGroup[] {
  const groups = new Map<string, { login: string; profiles: string[]; ssoSession?: string }>();
  for (const name of expired) {
    const holder = signInProfile(name, profiles);
    const login = holder?.name ?? name;
    const key =
      holder?.ssoSession === undefined ? `profile:${login}` : `session:${holder.ssoSession}`;
    const group = groups.get(key) ?? {
      login,
      profiles: [],
      ...(holder?.ssoSession === undefined ? {} : { ssoSession: holder.ssoSession }),
    };
    group.profiles.push(name);
    groups.set(key, group);
  }
  return [...groups.values()].map((group) => ({
    command: `aws sso login --profile ${group.login}`,
    profiles: group.profiles,
    ...(group.ssoSession === undefined ? {} : { ssoSession: group.ssoSession }),
  }));
}
