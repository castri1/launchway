/**
 * The checks that ask other programs: the sign-in check of each chosen AWS profile
 * (`aws sts get-caller-identity`) and the GitHub repository's OIDC subject and IDs (`gh api`).
 * Both go through a `CommandRunner`, so tests pass a fake one and nothing reaches AWS or GitHub.
 * What they found is data; `signInReport` turns it into the few lines the person reads, and the
 * raw messages of AWS and gh are details, shown with --verbose.
 */
import { type CommandRunner, callerIdentity, type Profile } from "@launchway/platform-shared";
import { loginGroups } from "./profiles.ts";
import { ARROW, wrapWords } from "./ui.ts";

/** An account slot that has an AWS profile: `devops` or an environment name. */
export interface ProfileSlot {
  readonly slot: string;
  readonly profile: string;
  /** The account chosen for the slot (typed, or from the config file), if known. */
  readonly account?: string;
}

/** What signing in with one profile found. */
export type SignInOutcome =
  | {
      readonly profile: string;
      readonly slots: readonly string[];
      readonly status: "ok";
      readonly account: string;
    }
  | {
      readonly profile: string;
      readonly slots: readonly string[];
      /** `expired`: the sign-in has expired (`aws sso login` fixes it); `failed`: anything else. */
      readonly status: "expired" | "failed";
      /** AWS's message, for --verbose. */
      readonly message: string;
    };

export interface SignInResult {
  /** The account each profile signed in to, by slot. */
  readonly accounts: ReadonlyMap<string, string>;
  /** One per profile checked, in order. */
  readonly outcomes: readonly SignInOutcome[];
  /** Why nothing was checked: the AWS CLI is missing. Never fatal. */
  readonly notChecked?: string;
  /** A profile that signs in to another account than the one chosen: fatal. */
  readonly errors: readonly string[];
}

/**
 * Signs in with each profile once. A failed or expired sign-in is never fatal; a profile that
 * signs in to a different account than the one chosen is an error, because the repository would
 * point the pipelines at the wrong account.
 */
export async function checkSignIns(
  runner: CommandRunner,
  slots: readonly ProfileSlot[],
): Promise<SignInResult> {
  const accounts = new Map<string, string>();
  const outcomes: SignInOutcome[] = [];
  const errors: string[] = [];
  const byProfile = new Map<string, ProfileSlot[]>();
  for (const slot of slots) {
    byProfile.set(slot.profile, [...(byProfile.get(slot.profile) ?? []), slot]);
  }
  for (const [profile, users] of byProfile) {
    const names = users.map((user) => user.slot);
    let identity: Awaited<ReturnType<typeof callerIdentity>>;
    try {
      identity = await callerIdentity(runner, profile);
    } catch (error) {
      // The AWS CLI is missing: no profile can be checked.
      return { accounts, outcomes, errors, notChecked: (error as Error).message };
    }
    if (!identity.ok) {
      outcomes.push({
        profile,
        slots: names,
        status: identity.expired ? "expired" : "failed",
        message: identity.message,
      });
      continue;
    }
    outcomes.push({ profile, slots: names, status: "ok", account: identity.account });
    for (const user of users) {
      if (user.account !== undefined && user.account !== identity.account) {
        errors.push(
          `Profile ${profile} signs in to account ${identity.account}, but ${user.slot} was given account ${user.account}. Fix: choose the profile of account ${user.account} for ${user.slot}, or give ${user.slot} account ${identity.account}.`,
        );
      } else {
        accounts.set(user.slot, identity.account);
      }
    }
  }
  return { accounts, outcomes, errors };
}

/** What the person reads about a sign-in check. */
export interface SignInReport {
  /** One line: how it went. */
  readonly summary: string;
  /** Short warnings, at most one about expired sign-ins. */
  readonly warnings: readonly string[];
  /** AWS's own messages, for --verbose. */
  readonly details: readonly string[];
  /** Whether a retry could change something (a sign-in failed or expired). */
  readonly retryable: boolean;
}

const named = (outcome: SignInOutcome) => `${outcome.profile} (${outcome.slots.join(", ")})`;

/** "a", "a and b", "a, b and c". */
export function listWords(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/**
 * The lines about a sign-in check. Expired sign-ins get one warning, with the `aws sso login`
 * commands that fix them, one per sign-in session the config file shows them sharing.
 */
export function signInReport(
  result: SignInResult,
  profiles: readonly Profile[],
  verbose = false,
): SignInReport {
  if (result.notChecked !== undefined) {
    return {
      summary: "Sign-in not checked",
      warnings: [`Sign-in not checked: ${result.notChecked}`],
      details: [],
      retryable: false,
    };
  }
  const ok = result.outcomes.flatMap((outcome) => (outcome.status === "ok" ? [outcome] : []));
  const expired = result.outcomes.filter((outcome) => outcome.status === "expired");
  const failed = result.outcomes.filter((outcome) => outcome.status === "failed");
  const total = result.outcomes.length;
  const summary =
    ok.length === total
      ? `Signed in: ${ok.map((o) => `${o.profile} ${ARROW} ${o.account}`).join(", ")}`
      : `Signed in with ${ok.length} of ${total} profile${total === 1 ? "" : "s"}`;
  const warnings: string[] = [];
  if (expired.length > 0) {
    const groups = loginGroups(
      expired.map((outcome) => outcome.profile),
      profiles,
    );
    const lines = [
      ...wrapWords(
        `The AWS sign-in has expired for ${listWords(expired.map(named))}. To sign in again, run:`,
        72,
      ),
      ...groups.map((group) => `  ${group.command}`),
    ];
    for (const group of groups) {
      if (group.ssoSession !== undefined && group.profiles.length > 1) {
        lines.push(
          `${groups.length === 1 ? "One login covers" : `${group.command} covers`} ${
            group.profiles.length === 2 ? "both" : `all ${group.profiles.length}`
          }: they share the sign-in session ${group.ssoSession}.`,
        );
      }
    }
    warnings.push(lines.join("\n"));
  }
  for (const outcome of failed) {
    warnings.push(
      `Profile ${named(outcome)} could not sign in${verbose ? "" : " (--verbose shows AWS's message)"}.`,
    );
  }
  const details = result.outcomes.flatMap((outcome) =>
    outcome.status === "ok"
      ? []
      : [`aws sts get-caller-identity --profile ${outcome.profile}: ${outcome.message}`],
  );
  return { summary, warnings, details, retryable: expired.length + failed.length > 0 };
}

export interface GitHubLookup {
  /** Only when the repository's OIDC tokens use GitHub's immutable subject. */
  readonly ids?: { readonly owner: number; readonly repo: number };
  /** Whether the owner is a user or an organization, when gh said. */
  readonly ownerType?: "User" | "Organization";
  /** How it went: a success, plain information, or a warning. */
  readonly level: "success" | "info" | "warn";
  /** What happened, in one sentence, to print. */
  readonly note: string;
  /** The details (gh's message, how the pipelines' role trusts the repository), for --verbose. */
  readonly detail?: string;
  /** GitHub says the owner doesn't exist: fatal. */
  readonly problem?: string;
}

const BY_NAME =
  "The pipelines' GitHub role then trusts the repository by name; pnpm github:setup, in the new repository, checks its OIDC subject and adds its IDs if needed.";
const LATER = "That's fine: the next steps say what to check.";

const firstLine = (text: string) => text.trim().split("\n")[0] ?? "";
const notFound = (stderr: string) => /\(HTTP 404\)/.test(stderr);

function ownerTypeOf(value: unknown): GitHubLookup["ownerType"] {
  return value === "User" || value === "Organization" ? value : undefined;
}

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
  const name = `${owner}/${repo}`;
  const version = await runner.run("gh", ["--version"], { capture: true });
  if (version.status !== 0) {
    return {
      level: "warn",
      note: `GitHub CLI (gh) not found, so ${name} wasn't checked. ${LATER}`,
      detail: BY_NAME,
    };
  }
  const repository = await runner.run("gh", ["api", `repos/${name}`], { capture: true });
  if (repository.status !== 0) {
    if (!notFound(repository.stderr)) {
      return {
        level: "warn",
        note: `gh couldn't check ${name}. ${LATER}`,
        detail: `gh api repos/${name}: ${firstLine(repository.stderr)}\n${BY_NAME}`,
      };
    }
    const user = await runner.run("gh", ["api", `users/${owner}`], { capture: true });
    if (user.status === 0) {
      let ownerType: GitHubLookup["ownerType"];
      try {
        ownerType = ownerTypeOf((JSON.parse(user.stdout) as { type?: unknown }).type);
      } catch {
        // The type only helps suggest a code owner.
      }
      return {
        level: "info",
        note: `${name} doesn't exist on GitHub yet; that's fine: pnpm github:setup, in the new repository, creates it and pushes.`,
        detail: `${owner} exists on GitHub. ${BY_NAME}`,
        ...(ownerType === undefined ? {} : { ownerType }),
      };
    }
    if (notFound(user.stderr)) {
      return {
        level: "warn",
        note: "",
        problem: `GitHub has no user or organization named ${owner} (gh api users/${owner}: Not Found). Fix: check the owner (--github <owner>/<repo>, or github.owner in an --answers file).`,
      };
    }
    return {
      level: "warn",
      note: `${name} isn't on GitHub yet (or gh can't see it), and gh couldn't check that ${owner} exists. ${LATER}`,
      detail: `gh api users/${owner}: ${firstLine(user.stderr)}\n${BY_NAME}`,
    };
  }
  let ids: { owner: number; repo: number } | undefined;
  let ownerType: GitHubLookup["ownerType"];
  try {
    const parsed = JSON.parse(repository.stdout) as {
      id?: unknown;
      owner?: { id?: unknown; type?: unknown };
    };
    if (typeof parsed.id === "number" && typeof parsed.owner?.id === "number") {
      ids = { owner: parsed.owner.id, repo: parsed.id };
    }
    ownerType = ownerTypeOf(parsed.owner?.type);
  } catch {
    // Reported below.
  }
  const withType = ownerType === undefined ? {} : { ownerType };
  const sub = `repos/${name}/actions/oidc/customization/sub`;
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
      level: "warn",
      note: `Found ${name} on GitHub, but gh couldn't read its OIDC settings. ${LATER}`,
      detail: `gh api ${sub}: ${subject.status === 0 ? "not JSON" : firstLine(subject.stderr)}\n${BY_NAME}`,
      ...withType,
    };
  }
  if (!immutable) {
    return {
      level: "success",
      note: `Found ${name} on GitHub.`,
      detail: `Its OIDC tokens name it, so the pipelines' GitHub role trusts it by name.`,
      ...withType,
    };
  }
  if (ids === undefined) {
    return {
      level: "warn",
      note: `Found ${name} on GitHub, but gh returned no IDs for it. ${LATER}`,
      detail: `${name}'s OIDC tokens use GitHub's immutable subject, but gh api repos/${name} returned no IDs. ${BY_NAME}`,
      ...withType,
    };
  }
  return {
    ids,
    level: "success",
    note: `Found ${name} on GitHub; its IDs are saved for the pipelines' GitHub role.`,
    detail: `Its OIDC tokens use GitHub's immutable subject, so the pipelines' GitHub role trusts it by its IDs: owner ${ids.owner}, repository ${ids.repo}.`,
    ...withType,
  };
}
