/**
 * The checks that ask other programs: the sign-in check of each chosen AWS profile
 * (`aws sts get-caller-identity`) and the GitHub repository's OIDC subject and IDs (`gh api`).
 * Both go through a `CommandRunner`, so tests pass a fake one and nothing reaches AWS or GitHub.
 */
import { type CommandRunner, callerIdentity } from "@launchway/platform-shared";

/** An account slot that has an AWS profile: `devops` or an environment name. */
export interface ProfileSlot {
  readonly slot: string;
  readonly profile: string;
  /** The account chosen for the slot (typed, or from the config file), if known. */
  readonly account?: string;
}

export interface SignInResult {
  /** The account each profile signed in to, by slot. */
  readonly accounts: ReadonlyMap<string, string>;
  /** Signed in, to print. */
  readonly ok: readonly string[];
  /** Expired or failed sign-ins and a missing AWS CLI: printed, never fatal. */
  readonly warnings: readonly string[];
  /** A profile that signs in to another account than the one chosen: fatal. */
  readonly errors: readonly string[];
}

/**
 * Signs in with each profile once. A failed or expired sign-in is a warning that suggests
 * `aws sso login`; a profile that signs in to a different account than the one chosen is an
 * error, because the repository would point the pipelines at the wrong account.
 */
export async function checkSignIns(
  runner: CommandRunner,
  slots: readonly ProfileSlot[],
): Promise<SignInResult> {
  const accounts = new Map<string, string>();
  const ok: string[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];
  const byProfile = new Map<string, ProfileSlot[]>();
  for (const slot of slots) {
    byProfile.set(slot.profile, [...(byProfile.get(slot.profile) ?? []), slot]);
  }
  for (const [profile, users] of byProfile) {
    const names = users.map((user) => user.slot).join(", ");
    let identity: Awaited<ReturnType<typeof callerIdentity>>;
    try {
      identity = await callerIdentity(runner, profile);
    } catch (error) {
      // The AWS CLI is missing: no profile can be checked.
      warnings.push(`Sign-in not checked: ${(error as Error).message}`);
      break;
    }
    if (!identity.ok) {
      warnings.push(
        `Profile ${profile} (${names}) could not sign in: ${identity.message}` +
          `\n  If its sign-in has expired, run: aws sso login --profile ${profile}` +
          "\n  Continuing: the sign-in is checked again when the account is set up.",
      );
      continue;
    }
    for (const user of users) {
      if (user.account !== undefined && user.account !== identity.account) {
        errors.push(
          `Profile ${profile} signs in to account ${identity.account}, but ${user.slot} was given account ${user.account}. Fix: choose the profile of account ${user.account} for ${user.slot}, or give ${user.slot} account ${identity.account}.`,
        );
      } else {
        accounts.set(user.slot, identity.account);
      }
    }
    if (users.every((user) => user.account === undefined || user.account === identity.account)) {
      ok.push(`Profile ${profile} signs in to ${identity.account} (${names}).`);
    }
  }
  return { accounts, ok, warnings, errors };
}

export interface GitHubLookup {
  /** Only when the repository's OIDC tokens use GitHub's immutable subject. */
  readonly ids?: { readonly owner: number; readonly repo: number };
  /** What happened, to print. */
  readonly note: string;
  /** GitHub says the owner doesn't exist: fatal. */
  readonly problem?: string;
}

const BY_NAME =
  "The pipelines' GitHub role then trusts the repository by name; the next steps say how to check its OIDC subject and add its IDs if needed.";

const firstLine = (text: string) => text.trim().split("\n")[0] ?? "";
const notFound = (stderr: string) => /\(HTTP 404\)/.test(stderr);

/**
 * What `devops.github.ids` should be, with `gh`. The IDs are written only when the repository's
 * OIDC tokens use GitHub's immutable subject (`use_immutable_subject` in
 * `gh api repos/<owner>/<repo>/actions/oidc/customization/sub`): the subject then names the
 * repository by its IDs, and the role must trust them. Otherwise the subject, and the role, use
 * the name. When the repository doesn't exist yet, checks that its owner does (`gh api
 * users/<owner>`, which answers for organizations too). Fails only when GitHub says the owner
 * doesn't exist; when gh can't tell (not installed, not signed in, no network), it warns.
 */
export async function lookUpGitHubIds(
  runner: CommandRunner,
  owner: string,
  repo: string,
): Promise<GitHubLookup> {
  const version = await runner.run("gh", ["--version"], { capture: true });
  if (version.status !== 0) {
    return {
      note: `Warning: GitHub CLI (gh) not found, so ${owner}/${repo} and its OIDC subject were not checked. ${BY_NAME}`,
    };
  }
  const repository = await runner.run("gh", ["api", `repos/${owner}/${repo}`], { capture: true });
  if (repository.status !== 0) {
    if (!notFound(repository.stderr)) {
      return {
        note: `Warning: gh couldn't check ${owner}/${repo} (${firstLine(repository.stderr)}). ${BY_NAME}`,
      };
    }
    const user = await runner.run("gh", ["api", `users/${owner}`], { capture: true });
    if (user.status === 0) {
      return {
        note: `${owner}/${repo} is not on GitHub yet (or gh can't see it); ${owner} exists. ${BY_NAME}`,
      };
    }
    if (notFound(user.stderr)) {
      return {
        note: "",
        problem: `GitHub has no user or organization named ${owner} (gh api users/${owner}: Not Found). Fix: check the owner (--github <owner>/<repo>, or github.owner in an --answers file).`,
      };
    }
    return {
      note: `Warning: ${owner}/${repo} is not on GitHub yet (or gh can't see it), and gh couldn't check that ${owner} exists (${firstLine(user.stderr)}). ${BY_NAME}`,
    };
  }
  let ids: { owner: number; repo: number } | undefined;
  try {
    const parsed = JSON.parse(repository.stdout) as { id?: unknown; owner?: { id?: unknown } };
    if (typeof parsed.id === "number" && typeof parsed.owner?.id === "number") {
      ids = { owner: parsed.owner.id, repo: parsed.id };
    }
  } catch {
    // Reported below.
  }
  const sub = `repos/${owner}/${repo}/actions/oidc/customization/sub`;
  const subject = await runner.run("gh", ["api", sub], { capture: true });
  let immutable: boolean | undefined;
  if (subject.status === 0) {
    try {
      const parsed = JSON.parse(subject.stdout) as { use_immutable_subject?: unknown };
      immutable = parsed.use_immutable_subject === true;
    } catch {
      // Reported below.
    }
  }
  if (immutable === undefined) {
    return {
      note: `Warning: found ${owner}/${repo} on GitHub, but gh couldn't read its OIDC subject (gh api ${sub}${
        subject.status === 0 ? ": not JSON" : `: ${firstLine(subject.stderr)}`
      }). ${BY_NAME}`,
    };
  }
  if (!immutable) {
    return {
      note: `Found ${owner}/${repo} on GitHub. Its OIDC tokens name it, so the pipelines' GitHub role trusts it by name.`,
    };
  }
  if (ids === undefined) {
    return {
      note: `Warning: ${owner}/${repo}'s OIDC tokens use GitHub's immutable subject, but gh api repos/${owner}/${repo} returned no IDs. ${BY_NAME}`,
    };
  }
  return {
    ids,
    note: `Found ${owner}/${repo} on GitHub. Its OIDC tokens use GitHub's immutable subject, so the pipelines' GitHub role trusts it by its IDs: owner ${ids.owner}, repository ${ids.repo}.`,
  };
}
