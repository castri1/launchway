/**
 * Finds the AWS profile on this machine that signs in to an account (design.md section 5,
 * "Finding AWS profiles"). Profile names differ on each machine, so they are never written to
 * tracked files: a choice between several profiles is remembered in
 * `.launchway/profiles.local.json`, which git ignores.
 *
 * Only the AWS config file (`~/.aws/config`, or `AWS_CONFIG_FILE`) is read. Never the
 * credentials file and never a cache.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { CommandRunner, Prompter } from "./runner.ts";

export interface Profile {
  readonly name: string;
  /** The account, when the config file says it; otherwise AWS has to be asked. */
  readonly account?: string;
  /** Where the account came from. */
  readonly via?: "sso_account_id" | "role_arn";
  readonly sourceProfile?: string;
  readonly ssoSession?: string;
  /** The profile's own `region` setting, when it has one. */
  readonly region?: string;
}

export interface AwsConfig {
  readonly profiles: readonly Profile[];
  /** Names of the `[sso-session …]` sections. */
  readonly ssoSessions: readonly string[];
}

const ROLE_ARN = /^arn:aws[a-z-]*:iam::(\d{12}):role\//;
const ACCOUNT_ID = /^\d{12}$/;

/** The config file the AWS CLI reads: `AWS_CONFIG_FILE`, or `~/.aws/config`. */
export function awsConfigPath(env: NodeJS.ProcessEnv, home: string): string {
  const fromEnv = env.AWS_CONFIG_FILE;
  if (fromEnv !== undefined && fromEnv !== "") {
    return fromEnv.startsWith("~/") ? path.join(home, fromEnv.slice(2)) : fromEnv;
  }
  return path.join(home, ".aws", "config");
}

/** Reads the `[default]`, `[profile …]` and `[sso-session …]` sections of an AWS config file. */
export function parseAwsConfig(text: string): AwsConfig {
  const sections: {
    kind: "profile" | "sso-session" | "other";
    name: string;
    values: Map<string, string>;
  }[] = [];
  let current: (typeof sections)[number] | undefined;

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+[#;].*$/, "");
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;

    const header = /^\[\s*(.+?)\s*\]$/.exec(trimmed);
    if (header) {
      const title = (header[1] as string).replace(/\s+/g, " ");
      if (title === "default") current = { kind: "profile", name: "default", values: new Map() };
      else if (title.startsWith("profile ")) {
        current = { kind: "profile", name: title.slice(8).trim(), values: new Map() };
      } else if (title.startsWith("sso-session ")) {
        current = { kind: "sso-session", name: title.slice(12).trim(), values: new Map() };
      } else current = { kind: "other", name: title, values: new Map() };
      sections.push(current);
      continue;
    }

    // Indented lines belong to a nested setting such as `s3 =`; they never hold the account.
    if (current === undefined || /^\s/.test(line)) continue;
    const pair = /^([A-Za-z0-9_.-]+)\s*=\s*(.*)$/.exec(trimmed);
    if (pair) current.values.set((pair[1] as string).toLowerCase(), (pair[2] as string).trim());
  }

  // A later section with the same name adds to the earlier one, as in the AWS CLI.
  const profiles = new Map<string, Map<string, string>>();
  const ssoSessions = new Set<string>();
  for (const section of sections) {
    if (section.kind === "sso-session") ssoSessions.add(section.name);
    if (section.kind !== "profile") continue;
    const merged = profiles.get(section.name) ?? new Map<string, string>();
    for (const [key, value] of section.values) merged.set(key, value);
    profiles.set(section.name, merged);
  }

  return {
    profiles: [...profiles].map(([name, values]) => toProfile(name, values)),
    ssoSessions: [...ssoSessions],
  };
}

function toProfile(name: string, values: Map<string, string>): Profile {
  const sourceProfile = values.get("source_profile");
  const ssoSession = values.get("sso_session");
  const region = values.get("region");
  const extra = {
    ...(sourceProfile ? { sourceProfile } : {}),
    ...(ssoSession ? { ssoSession } : {}),
    ...(region ? { region } : {}),
  };
  // A role profile signs in as its role, whatever its source profile is.
  const roleAccount = ROLE_ARN.exec(values.get("role_arn") ?? "")?.[1];
  if (roleAccount) return { name, account: roleAccount, via: "role_arn", ...extra };
  const ssoAccount = values.get("sso_account_id");
  if (ssoAccount && ACCOUNT_ID.test(ssoAccount)) {
    return { name, account: ssoAccount, via: "sso_account_id", ...extra };
  }
  return { name, ...extra };
}

export type Identity =
  | { readonly ok: true; readonly account: string; readonly arn: string }
  | { readonly ok: false; readonly expired: boolean; readonly message: string };

const EXPIRED =
  /expired|aws sso login|aws login|Error loading SSO Token|UnauthorizedSSOToken|InvalidGrant|Token is invalid/i;

/** Asks AWS who a profile signs in as (`aws sts get-caller-identity`). */
export async function callerIdentity(runner: CommandRunner, profile: string): Promise<Identity> {
  const result = await runner.run(
    "aws",
    ["sts", "get-caller-identity", "--profile", profile, "--output", "json"],
    { capture: true },
  );
  if (result.status === 127) {
    throw new Error(
      "the AWS CLI (`aws`) was not found. Fix: install AWS CLI v2 " +
        "(https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html) and run the command again.",
    );
  }
  if (result.status !== 0) {
    const message = result.stderr.trim().split("\n").filter(Boolean).at(-1) ?? "no error message";
    return { ok: false, expired: EXPIRED.test(result.stderr), message };
  }
  try {
    const parsed = JSON.parse(result.stdout) as { Account?: unknown; Arn?: unknown };
    if (typeof parsed.Account === "string") {
      return { ok: true, account: parsed.Account, arn: String(parsed.Arn ?? "") };
    }
  } catch {
    // Reported below.
  }
  return {
    ok: false,
    expired: false,
    message: "`aws sts get-caller-identity` returned no account",
  };
}

export interface ProfileTarget {
  /** `devops` or an environment name. */
  readonly name: string;
  readonly account: string;
  readonly region: string;
}

export interface ProfileDeps {
  readonly runner: CommandRunner;
  readonly prompter: Prompter;
  readonly log: (line: string) => void;
  /** The AWS config file; see `awsConfigPath`. */
  readonly configPath: string;
  /** `.launchway/profiles.local.json` in the repository. */
  readonly choicesPath: string;
}

export function readChoices(choicesPath: string): Record<string, string> {
  if (!existsSync(choicesPath)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(choicesPath, "utf8"));
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return Object.fromEntries(
        Object.entries(parsed).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        ),
      );
    }
  } catch {
    // A broken file is treated as empty and rewritten on the next choice.
  }
  return {};
}

function saveChoice(choicesPath: string, account: string, profile: string): void {
  const choices = { ...readChoices(choicesPath), [account]: profile };
  mkdirSync(path.dirname(choicesPath), { recursive: true });
  writeFileSync(choicesPath, `${JSON.stringify(choices, null, 2)}\n`);
}

function noProfileMessage(
  target: ProfileTarget,
  configPath: string,
  config: AwsConfig,
  asked: readonly string[],
  expired: readonly string[],
): string {
  const lines = [
    `no AWS profile on this machine signs in to account ${target.account} (${target.name}).`,
    `Read ${configPath}: ${config.profiles.length} profile(s), none with this account in sso_account_id or role_arn.`,
  ];
  if (asked.length > 0) lines.push(`Asked AWS about: ${asked.join(", ")}.`);
  if (expired.length > 0) {
    lines.push(
      `These profiles could not be checked because their sign-in has expired: ${expired.join(", ")}.`,
      ...expired.map((name) => `  aws sso login --profile ${name}`),
    );
  }
  const session = config.ssoSessions[0] ?? "<your sso-session>";
  lines.push(
    "Fix: add a profile for this account with `aws configure sso`, or add one by hand to the config file:",
    "",
    `  [profile <any name>]`,
    `  sso_session = ${session}`,
    `  sso_account_id = ${target.account}`,
    "  sso_role_name = AdministratorAccess",
    `  region = ${target.region}`,
    "",
    "Then run the command again. To use a profile by name, pass --profile <name>.",
  );
  return lines.join("\n");
}

/**
 * Returns the profile to use for `target`:
 * 1. `explicit` (`--profile`), when given;
 * 2. the choice remembered in `.launchway/profiles.local.json`, if that profile still exists;
 * 3. the profiles whose account is in the config file (`sso_account_id`, `role_arn`);
 * 4. if none, the other profiles, by asking AWS with `sts get-caller-identity`.
 * One match is used; several are offered once and the choice is remembered.
 * The caller still checks the identity of the profile returned.
 */
export async function resolveProfile(
  target: ProfileTarget,
  deps: ProfileDeps,
  explicit?: string,
): Promise<string> {
  if (explicit !== undefined) {
    deps.log(`Using profile ${explicit} (--profile).`);
    return explicit;
  }

  const config: AwsConfig = existsSync(deps.configPath)
    ? parseAwsConfig(readFileSync(deps.configPath, "utf8"))
    : { profiles: [], ssoSessions: [] };
  const names = new Set(config.profiles.map((profile) => profile.name));

  const remembered = readChoices(deps.choicesPath)[target.account];
  if (remembered !== undefined && names.has(remembered)) {
    deps.log(`Using profile ${remembered} (remembered in .launchway/profiles.local.json).`);
    return remembered;
  }

  let matches = config.profiles
    .filter((profile) => profile.account === target.account)
    .map((profile) => profile.name);
  const asked: string[] = [];
  const expired: string[] = [];

  if (matches.length === 0) {
    for (const profile of config.profiles.filter((p) => p.account === undefined)) {
      deps.log(`Asking AWS which account profile ${profile.name} signs in to…`);
      asked.push(profile.name);
      const identity = await callerIdentity(deps.runner, profile.name);
      if (identity.ok && identity.account === target.account) matches.push(profile.name);
      if (!identity.ok && identity.expired) expired.push(profile.name);
    }
  }

  if (matches.length === 0) {
    throw new Error(noProfileMessage(target, deps.configPath, config, asked, expired));
  }
  matches = [...new Set(matches)];
  if (matches.length === 1) {
    deps.log(`Using profile ${matches[0]} for ${target.name} (${target.account}).`);
    return matches[0] as string;
  }

  const chosen = await deps.prompter.choose(
    `Several AWS profiles sign in to ${target.name} (${target.account}). Which one should be used?`,
    matches,
  );
  saveChoice(deps.choicesPath, target.account, chosen);
  deps.log(
    `Using profile ${chosen}; remembered in .launchway/profiles.local.json (git ignores it).`,
  );
  return chosen;
}
