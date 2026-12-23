/**
 * Collects the answers (`LaunchwayAnswers` from @launchway/config) and the chosen AWS profiles:
 * from flags first, then the --answers file, then questions on a terminal. Without a terminal a
 * missing answer is not guessed: every one is listed with the flag that gives it.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import {
  DEFAULT_BUDGET_USD,
  type EnvironmentAnswers,
  type LaunchwayAnswers,
  PLACEHOLDER_COUNT,
  validateAnswers,
} from "@launchway/config";
import { type CommandRunner, type Profile, parseAwsConfig } from "@launchway/platform-shared";
import { type Flags, GITHUB_OWNER, GITHUB_REPO, githubProblem, UsageError } from "./args.ts";
import { checkSignIns, lookUpGitHubIds, signInReport } from "./checks.ts";
import { profileLabel, rankProfiles } from "./profiles.ts";
import type { Option, Prompt } from "./prompt.ts";
import { ARROW, type Ui } from "./ui.ts";

/** What --answers reads and --print-answers writes: the answers and the chosen profiles. */
export interface AnswersFile extends LaunchwayAnswers {
  /** The AWS profile of each account, by `devops` or environment name. Stays on this machine. */
  readonly profiles?: Readonly<Record<string, string>>;
}

export interface Collected {
  readonly answers: LaunchwayAnswers;
  /**
   * Whether production is the last environment only because nothing said otherwise (no
   * terminal, no --production, no environment named prod or production): the summary says so.
   */
  readonly productionDefaulted?: boolean;
  /** The AWS profile of each account that has one, by `devops` or environment name. */
  readonly profiles: Readonly<Record<string, string>>;
}

/** Answers that can't be asked without a terminal, each with the flag that gives it. */
export class MissingAnswers extends Error {
  /** Each missing answer: the flag to add, and what it is. */
  readonly flags: readonly (readonly [flag: string, what: string])[];

  constructor(flags: readonly (readonly [flag: string, what: string])[]) {
    const width = Math.max(...flags.map(([flag]) => flag.length));
    super(
      [
        "create-launchway: these answers are missing, and there is no terminal to ask them on:",
        ...flags.map(([flag, what]) => `  ${flag.padEnd(width)}  ${what}`),
        "Add them to the command (or to an --answers file) and run it again. create-launchway --help lists every flag.",
      ].join("\n"),
    );
    this.flags = flags;
  }
}

/** A check failed (a profile of another account, a folder that isn't empty): exit code 1. */
export class CheckFailed extends Error {}

export interface CollectDeps {
  readonly flags: Flags;
  readonly file?: Partial<AnswersFile>;
  /** Questions on a terminal; undefined without one. */
  readonly prompt?: Prompt;
  readonly runner: CommandRunner;
  /** The AWS config file (`awsConfigPath`) and its text, if it exists. */
  readonly awsConfigPath: string;
  readonly awsConfigText?: string;
  /** The home folder, to show the config file as `~/.aws/config`. */
  readonly home?: string;
  /** What the person reads: progress, warnings, details. */
  readonly ui: Ui;
  /** Throws `CheckFailed`, or returns a problem, when `<name>` can't be created here. */
  readonly checkTarget: (name: string) => string | undefined;
  /** Whether confirmation will be needed (not --dry-run or --print-answers). */
  readonly needsConfirmation: boolean;
}

const NAME = /^[a-z][a-z0-9-]{0,213}$/;
const ENVIRONMENT = /^[a-z][a-z0-9-]{0,19}$/;
const ACCOUNT_ID = /^\d{12}$/;
const REGION = /^[a-z]{2}(-[a-z]+)+-\d+$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CODEOWNER = /^@[A-Za-z0-9](-?[A-Za-z0-9]){0,38}(\/[A-Za-z0-9._-]+)?$/;
const DEFAULT_ENVIRONMENTS = ["staging", "prod"];
const FOUR_ENVIRONMENTS = ["dev", "qa", "staging", "prod"];
const SANDBOX_ENVIRONMENTS = ["dev", "qa", "staging", "sandbox", "prod"];
const DEFAULT_REGION = "us-east-1";

/** One account: devops (index 0) or an environment. */
interface Slot {
  readonly name: string;
  readonly index: number;
  readonly allowLater: boolean;
  profile?: string;
  account?: string;
  later: boolean;
}

const nameProblem = (name: string) =>
  NAME.test(name)
    ? undefined
    : `"${name}" can't be a repository name: use lowercase letters, digits and dashes, starting with a letter, such as acme-platform.`;

function environmentsProblem(names: readonly string[]): string | undefined {
  if (names.length === 0) return "Give at least one environment, such as staging,prod.";
  if (names.length > 8) return "Launchway supports at most 8 environments.";
  const bad = names.find((name) => !ENVIRONMENT.test(name));
  if (bad !== undefined) {
    return `"${bad}" can't be an environment name: use lowercase letters, digits and dashes, starting with a letter.`;
  }
  if (names.includes("devops")) {
    return "devops is the pipelines' account, not an environment: leave it out of the list.";
  }
  const duplicate = names.find((name, i) => names.indexOf(name) !== i);
  if (duplicate !== undefined) return `${duplicate} is in the list twice.`;
  return undefined;
}

/** The environments named `prod` or `production`, which are production without asking. */
const NAMED_PRODUCTION = new Set(["prod", "production"]);

const emailProblem = (email: string) =>
  EMAIL.test(email) ? undefined : `"${email}" is not an email address.`;

function codeownersProblem(owners: readonly string[]): string | undefined {
  if (owners.length === 0) return "Give at least one code owner, such as @acme/platform.";
  const bad = owners.find((owner) => !CODEOWNER.test(owner));
  return bad === undefined ? undefined : `"${bad}" is not a GitHub handle: use @user or @org/team.`;
}

/**
 * Why a bare `@<org>` can't be a code owner when `org` is an organization: CODEOWNERS needs a
 * user or a team (`@org/team`); a bare organization owns nothing, so no review would be required.
 */
export function bareOrganizationProblem(
  owners: readonly string[],
  organization: string,
): string | undefined {
  const bare = owners.find((owner) => owner.toLowerCase() === `@${organization.toLowerCase()}`);
  return bare === undefined
    ? undefined
    : `${bare} is an organization: CODEOWNERS needs a user or a team, such as ${bare}/platform. A bare organization owns nothing, so no review would be required.`;
}

const splitList = (text: string) =>
  text
    .split(/[\s,]+/)
    .map((item) => item.trim())
    .filter((item) => item !== "");

/** The config file as the person knows it: `~/.aws/config` when it is in the home folder. */
export function shownConfigPath(configPath: string, home: string | undefined): string {
  return home !== undefined && home !== "" && configPath.startsWith(`${home}/`)
    ? `~/${configPath.slice(home.length + 1)}`
    : configPath;
}

export async function collect(deps: CollectDeps): Promise<Collected> {
  const { flags, prompt, ui } = deps;
  const file = deps.file ?? {};
  const missing: [flag: string, what: string][] = [];
  // The file's GitHub repository goes into gh commands: check it like --github, before any runs.
  if (file.github !== undefined) {
    const problem =
      file.github === null || typeof file.github !== "object"
        ? '"github" must be {"owner": …, "repo": …}.'
        : githubProblem(file.github.owner, file.github.repo);
    if (problem !== undefined) throw new UsageError(`--answers: github: ${problem}`);
  }

  // 1. The name, and the folder it becomes.
  let name = flags.name ?? file.name;
  if (name !== undefined) {
    const problem = nameProblem(name);
    if (problem !== undefined) throw new UsageError(problem);
    const target = deps.checkTarget(name);
    if (target !== undefined) throw new CheckFailed(target);
  } else if (prompt) {
    name = await prompt.text("Repository name (also the folder it creates)", {
      placeholder: "acme-platform",
      check: (answer) => nameProblem(answer) ?? deps.checkTarget(answer),
    });
  } else {
    missing.push([
      "<name>",
      "the repository's name, as the first argument: create-launchway <name>",
    ]);
  }

  // 2. Environments.
  let environments = flags.environments ?? file.environments?.map((env) => env.name);
  if (environments === undefined && prompt) {
    const choices: Option<"two" | "four" | "sandbox" | "other">[] = [
      { value: "two", label: DEFAULT_ENVIRONMENTS.join(` ${ARROW} `) },
      { value: "four", label: FOUR_ENVIRONMENTS.join(` ${ARROW} `) },
      { value: "sandbox", label: SANDBOX_ENVIRONMENTS.join(` ${ARROW} `) },
      { value: "other", label: "Another list", hint: "up to 8, in deployment order" },
    ];
    const picked = await prompt.select("Environments, in deployment order", choices, "two");
    environments =
      picked === "two"
        ? DEFAULT_ENVIRONMENTS
        : picked === "four"
          ? FOUR_ENVIRONMENTS
          : picked === "sandbox"
            ? SANDBOX_ENVIRONMENTS
            : splitList(
                await prompt.text("Environments, in deployment order, separated by commas", {
                  placeholder: "dev, staging, prod",
                  check: (answer) => environmentsProblem(splitList(answer)),
                }),
              );
  }
  environments ??= DEFAULT_ENVIRONMENTS;
  const envProblem = environmentsProblem(environments);
  if (envProblem !== undefined) throw new UsageError(`--environments: ${envProblem}`);
  const names = environments;
  const fileEnvironments = new Map((file.environments ?? []).map((env) => [env.name, env]));
  const slotNames = ["devops", ...names];
  checkSlotNames(flags, names, slotNames);

  // Production: --production (which replaces the file's marks), the answers file, the
  // environments named prod or production (both, when both are there), or a question (every
  // environment, the last by default). Without a terminal: the last, and the summary says so.
  // An environment named like production is always production: the repository's check refuses
  // one left unmarked while another is marked.
  let production: string[];
  let productionDefaulted = false;
  const fromFile = names.filter((name) => fileEnvironments.get(name)?.production === true);
  const named = names.filter((name) => NAMED_PRODUCTION.has(name));
  let source = "--environments";
  if (flags.production !== undefined) {
    if (!names.includes(flags.production)) {
      throw new UsageError(
        `--production ${flags.production}: ${flags.production} is not an environment here (${names.join(", ")}).`,
      );
    }
    production = [flags.production];
    source = `--production ${flags.production}`;
  } else if (fromFile.length > 0) {
    production = fromFile;
    source = "--answers";
  } else if (named.length > 0) {
    production = named;
  } else if (prompt) {
    production = [
      await prompt.select(
        "Which environment is production?\nIt serves real users: its deploys always need your approval, and its data gets deletion protection and backups.",
        names.map((name) => ({ value: name, label: name })),
        names.at(-1),
      ),
    ];
  } else {
    production = [names.at(-1) as string];
    productionDefaulted = true;
  }
  const unmarked = named.filter((name) => !production.includes(name));
  if (unmarked.length > 0) {
    const [first] = unmarked as [string];
    throw new UsageError(
      named.length > 1
        ? `${source}: prod and production are both named like production, so both are production. Leave out --production and the answers file's production marks, or rename one of them.`
        : `${source}: ${first} is named like production but isn't marked production; choose it with --production ${first}, or rename it.`,
    );
  }

  // Approvals: production always needs one; --approval (which replaces the file's approvals),
  // the answers file or a question adds others. Without a terminal, none.
  const others = names.filter((name) => !production.includes(name));
  let approvals: string[];
  if (flags.approvals !== undefined) {
    for (const name of flags.approvals) {
      if (!names.includes(name)) {
        throw new UsageError(
          `--approval ${name}: ${name} is not an environment here (${names.join(", ")}).`,
        );
      }
    }
    // Production in the list changes nothing: it always needs approval.
    approvals = others.filter((name) => flags.approvals?.includes(name));
  } else if (file.environments !== undefined) {
    approvals = others.filter((name) => fileEnvironments.get(name)?.approvalBefore === true);
  } else if (prompt && others.length > 0) {
    ui.info(
      `${listed(production)} always ${production.length === 1 ? "needs" : "need"} your approval before ${production.length === 1 ? "it deploys" : "they deploy"}.`,
    );
    approvals = await prompt.multiselect(
      "Which other environments also need your approval?\nNone is the default: they deploy as soon as the environment before them has passed.",
      others.map((name) => ({ value: name, label: name })),
      [],
    );
  } else {
    approvals = [];
  }

  // 3. Accounts.
  const profiles =
    deps.awsConfigText === undefined ? [] : parseAwsConfig(deps.awsConfigText).profiles;
  const byName = new Map(profiles.map((profile) => [profile.name, profile]));
  const slots: Slot[] = slotNames.map((slotName, index) => ({
    name: slotName,
    index,
    allowLater: index < PLACEHOLDER_COUNT,
    later: false,
  }));
  const shownConfig = shownConfigPath(deps.awsConfigPath, deps.home);
  let introduced = false;
  const introduce = () => {
    if (introduced) return;
    introduced = true;
    ui.info(
      profiles.length === 0
        ? `No AWS profiles in ${shownConfig}: type account IDs, or leave them for later.`
        : `Pick the AWS account of devops and of each environment from the ${profiles.length} profile${profiles.length === 1 ? "" : "s"} in ${shownConfig}.`,
    );
  };

  for (const slot of slots) {
    const isDevops = slot.index === 0;
    const flagProfile = isDevops ? flags.devopsProfile : flags.profiles.get(slot.name);
    const flagAccount = isDevops ? flags.devopsAccount : flags.accounts.get(slot.name);
    const fromFlags = flagProfile !== undefined || flagAccount !== undefined;
    const fileEntry = isDevops ? file.devops : fileEnvironments.get(slot.name);
    const profile = fromFlags ? flagProfile : file.profiles?.[slot.name];
    const accountText = fromFlags
      ? flagAccount
      : fileEntry === undefined
        ? undefined
        : (fileEntry.account ?? (profile === undefined ? "later" : undefined));
    const accountFlag = isDevops ? "--devops-account" : `--account ${slot.name}=`;
    const profileFlag = isDevops ? "--devops-profile" : `--profile ${slot.name}=`;

    if (profile === undefined && accountText === undefined) {
      if (prompt) {
        introduce();
        await askAccount(prompt, slot, slots, profiles, names);
      } else {
        const later = slot.allowLater ? "|later" : "";
        missing.push(
          isDevops
            ? [
                `--devops-profile <profile> or --devops-account <id${later}>`,
                "the devops account (it holds the pipelines)",
              ]
            : [
                `--profile ${slot.name}=<profile> or --account ${slot.name}=<id${later}>`,
                `the ${slot.name} account`,
              ],
        );
      }
      continue;
    }
    if (profile !== undefined) {
      const known = byName.get(profile);
      if (known === undefined) {
        throw new UsageError(
          `${profileFlag}${isDevops ? " " : ""}${profile}: there is no profile ${profile} in ${deps.awsConfigPath}. ${
            profiles.length > 0
              ? `Its profiles: ${profiles.map((p) => p.name).join(", ")}.`
              : "It has no profiles."
          } Fix: add one with \`aws configure sso\`, or give the account ID with ${accountFlag}${isDevops ? " " : ""}<id>.`,
        );
      }
      slot.profile = profile;
      slot.account = known.account;
    }
    if (accountText !== undefined) {
      if (accountText === "later") {
        if (!slot.allowLater) {
          throw new UsageError(
            `${accountFlag}${isDevops ? " " : ""}later: only devops and the first two environments may be left for later; ${slot.name} needs its 12-digit account ID.`,
          );
        }
        if (slot.profile !== undefined) {
          throw new UsageError(
            `${slot.name} has profile ${slot.profile} and account "later". Fix: give one of them.`,
          );
        }
        slot.later = true;
      } else if (!ACCOUNT_ID.test(accountText)) {
        throw new UsageError(
          `${accountFlag}${isDevops ? " " : ""}${accountText}: an account ID has 12 digits${slot.allowLater ? ', or give "later"' : ""}.`,
        );
      } else if (slot.account !== undefined && slot.account !== accountText) {
        throw new UsageError(
          `${slot.name}: profile ${slot.profile} is for account ${slot.account} (in ${deps.awsConfigPath}), not ${accountText}. Fix: give the profile of account ${accountText}, or leave out the account ID.`,
        );
      } else {
        slot.account = accountText;
      }
    }
  }

  // 4. Region: the devops profile's, or us-east-1.
  const devopsSlot = slots[0] as Slot;
  const regionDefault =
    (devopsSlot.profile === undefined ? undefined : byName.get(devopsSlot.profile)?.region) ??
    DEFAULT_REGION;
  let region = flags.region ?? file.region;
  if (region === undefined && prompt) {
    region = await prompt.text("AWS region for every account", {
      default: regionDefault,
      check: (answer) =>
        REGION.test(answer) ? undefined : `"${answer}" is not a region, such as us-east-1.`,
    });
  }
  region ??= regionDefault;
  if (!REGION.test(region)) {
    throw new UsageError(`--region ${region}: not a region name, such as us-east-1.`);
  }

  // 5. Sign-in check of every chosen profile. Without a terminal, once an answer is missing the
  // run fails anyway: nothing more is asked of AWS or GitHub.
  const withProfile = slots.filter((slot) => slot.profile !== undefined);
  if (withProfile.length > 0 && !flags.skipSignInCheck && missing.length === 0) {
    let pending = withProfile;
    for (;;) {
      const progress = ui.progress(
        "Checking that each profile can sign in (aws sts get-caller-identity)",
      );
      const result = await checkSignIns(
        deps.runner,
        pending.map((slot) => ({
          slot: slot.name,
          profile: slot.profile as string,
          ...(slot.account === undefined ? {} : { account: slot.account }),
        })),
      );
      if (result.errors.length > 0) {
        progress.fail("A profile signs in to another account than the one chosen");
        throw new CheckFailed(result.errors.join("\n"));
      }
      const report = signInReport(result, profiles, ui.verbose);
      if (report.warnings.length === 0) progress.done(report.summary);
      else progress.warn(report.summary);
      for (const slot of pending) slot.account ??= result.accounts.get(slot.name);
      for (const warning of report.warnings) ui.warn(warning);
      for (const detail of report.details) ui.detail(detail);
      if (!report.retryable) break;
      if (!prompt) {
        ui.info("Continuing: each sign-in is checked again when its account is set up.");
        break;
      }
      const retry = await prompt.select(
        "What next?",
        [
          { value: true, label: "Retry the sign-in check", hint: "after signing in" },
          {
            value: false,
            label: "Continue without checking",
            hint: "checked again at account setup",
          },
        ],
        true,
      );
      if (!retry) break;
      const failed = new Set(
        result.outcomes.filter((o) => o.status !== "ok").map((o) => o.profile),
      );
      pending = pending.filter((slot) => failed.has(slot.profile as string));
    }
  }
  const unknownAccounts = slots.filter((s) => s.profile !== undefined && s.account === undefined);
  for (const slot of missing.length === 0 ? unknownAccounts : []) {
    const isDevops = slot.index === 0;
    if (prompt) {
      const answer = await prompt.text(
        `Account ID for ${slot.name}\nProfile ${slot.profile} didn't sign in, so its account ID is unknown.`,
        {
          placeholder: `12 digits${slot.allowLater ? ', or "later"' : ""}`,
          check: (text) => accountProblem(text, slot, slots),
        },
      );
      if (answer === "later") slot.later = true;
      else slot.account = answer;
    } else {
      missing.push([
        isDevops ? "--devops-account <id>" : `--account ${slot.name}=<id>`,
        `the account of profile ${slot.profile}: it is not in the AWS config file, and the sign-in check ${flags.skipSignInCheck ? "was skipped" : "didn't find it"}`,
      ]);
    }
  }
  if (prompt) {
    const taken = slots.filter((slot) => slot.account !== undefined);
    for (const slot of taken) {
      const other = taken.find(
        (s) => s !== slot && s.account === slot.account && s.index < slot.index,
      );
      if (other !== undefined) {
        throw new CheckFailed(
          `${slot.name} and ${other.name} both use account ${slot.account}. Each environment, and devops, needs its own account.`,
        );
      }
    }
  }

  // 6. GitHub.
  let github: { owner: string; repo: string; ids?: { owner: number; repo: number } } | undefined =
    flags.github ?? (file.github === undefined ? undefined : { ...file.github });
  if (github === undefined && prompt) {
    const owner = await prompt.text("GitHub owner of the repository (a user or an organization)", {
      placeholder: "acme",
      check: (answer) =>
        GITHUB_OWNER.test(answer) ? undefined : "Type a GitHub user or organization name.",
    });
    const repo = await prompt.text("GitHub repository name", {
      ...(name === undefined ? {} : { default: name }),
      check: (answer) =>
        GITHUB_REPO.test(answer) ? undefined : "Type a repository name, such as acme-platform.",
    });
    github = { owner, repo };
  }
  let ownerType: "User" | "Organization" | undefined;
  if (github === undefined) {
    missing.push(["--github <owner>/<repo>", "the GitHub repository that will hold the code"]);
  } else if ((github.ids === undefined || flags.github !== undefined) && missing.length === 0) {
    const progress = ui.progress(`Checking ${github.owner}/${github.repo} on GitHub`);
    const lookup = await lookUpGitHubIds(deps.runner, github.owner, github.repo);
    if (lookup.problem !== undefined) {
      progress.fail(`GitHub has no user or organization named ${github.owner}`);
      throw new CheckFailed(lookup.problem);
    }
    if (lookup.level === "warn") progress.warn(lookup.note);
    else progress.done(lookup.note);
    if (lookup.detail !== undefined) ui.detail(lookup.detail);
    ownerType = lookup.ownerType;
    github = { owner: github.owner, repo: github.repo, ...(lookup.ids ? { ids: lookup.ids } : {}) };
  }

  // 7. Code owners.
  let codeowners = flags.codeowners ?? file.codeowners?.slice();
  if (codeowners === undefined && prompt) {
    const owner = github?.owner;
    // Fail closed: `@<owner>` is suggested only when gh said the owner is a user. An
    // organization can't own code itself (one of its teams does), and an unknown owner may be
    // one, so then nothing is suggested and the answer must be typed.
    const suggested = owner !== undefined && ownerType === "User" ? `@${owner}` : undefined;
    const orgProblem = (owners: readonly string[]) =>
      owner !== undefined && ownerType === "Organization"
        ? bareOrganizationProblem(owners, owner)
        : undefined;
    codeowners = splitList(
      await prompt.text(
        [
          "Platform owners (GitHub users or teams, separated by spaces)",
          "They must review every change to accounts, pipelines, CI and agent",
          "instructions; GitHub enforces it with .github/CODEOWNERS.",
        ].join("\n"),
        {
          ...(suggested === undefined
            ? { placeholder: owner === undefined ? "@acme/platform" : `@${owner}/platform` }
            : { default: suggested }),
          check: (answer) => codeownersProblem(splitList(answer)) ?? orgProblem(splitList(answer)),
        },
      ),
    );
  }
  if (codeowners === undefined) {
    missing.push([
      "--codeowner <@handle>",
      "a platform owner for CODEOWNERS, such as @acme/platform (repeatable)",
    ]);
  } else {
    // Owners given by flag or in the answers file get the same checks as typed ones: an
    // organization alone is refused when gh says it is one (when gh can't tell, it is accepted).
    const owner = github?.owner;
    const problem =
      codeownersProblem(codeowners) ??
      (owner !== undefined && ownerType === "Organization"
        ? bareOrganizationProblem(codeowners, owner)
        : undefined);
    if (problem !== undefined) {
      const source = flags.codeowners !== undefined ? "--codeowner" : "--answers: codeowners";
      throw new UsageError(`${source}: ${problem}`);
    }
  }

  // 8. Alert emails.
  const fileEmail = (slot: Slot) =>
    slot.index === 0 ? file.devops?.alertEmail : fileEnvironments.get(slot.name)?.alertEmail;
  const emails = new Map<string, string>();
  for (const slot of slots) {
    const email = flags.alertEmails.get(slot.name) ?? flags.alertEmail ?? fileEmail(slot);
    if (email === undefined) continue;
    const problem = emailProblem(email);
    if (problem !== undefined) throw new UsageError(`--alert-email: ${problem}`);
    emails.set(slot.name, email);
  }
  const noEmail = slots.filter((slot) => !emails.has(slot.name));
  if (noEmail.length > 0 && prompt) {
    const email = await prompt.text(
      "Email for alerts and budget warnings\nA role address that outlives people works best.",
      { placeholder: "aws-alerts@example.com", check: emailProblem },
    );
    const all =
      noEmail.length === 1 ||
      (await prompt.confirm(
        `Send the alerts of every account (${noEmail.map((s) => s.name).join(", ")}) to ${email}?`,
        true,
      ));
    for (const slot of noEmail) {
      emails.set(
        slot.name,
        all
          ? email
          : await prompt.text(`Email for ${slot.name}'s alerts`, {
              default: email,
              check: emailProblem,
            }),
      );
    }
  } else if (noEmail.length > 0) {
    if (noEmail.length === slots.length) {
      missing.push([
        "--alert-email <email>",
        "where every account's alerts go (or --alert-email <account>=<email> for each)",
      ]);
    } else {
      for (const slot of noEmail) {
        missing.push([`--alert-email ${slot.name}=<email>`, `where ${slot.name}'s alerts go`]);
      }
    }
  }

  // 9. Budgets.
  const defaultBudget = (slot: Slot) =>
    slot.index === 0 ? DEFAULT_BUDGET_USD.devops : DEFAULT_BUDGET_USD.environment;
  const fileBudget = (slot: Slot) =>
    slot.index === 0 ? file.devops?.budgetUsd : fileEnvironments.get(slot.name)?.budgetUsd;
  const budgets = new Map<string, number>();
  for (const slot of slots) {
    const budget = flags.budgets.get(slot.name) ?? fileBudget(slot);
    if (budget !== undefined) budgets.set(slot.name, budget);
  }
  const noBudget = slots.filter((slot) => !budgets.has(slot.name));
  if (noBudget.length > 0 && prompt) {
    const list = noBudget.map((slot) => `${slot.name} $${defaultBudget(slot)}`).join(", ");
    const keep = await prompt.confirm(
      `Keep these monthly budgets? ${list}\nA budget is free: it emails at 80% of actual and 100% of forecast spend.`,
      true,
    );
    for (const slot of noBudget) {
      budgets.set(
        slot.name,
        keep
          ? defaultBudget(slot)
          : Number(
              await prompt.text(`Monthly budget of ${slot.name}, in US dollars`, {
                default: String(defaultBudget(slot)),
                check: (text) =>
                  Number.isFinite(Number(text)) && Number(text) > 0
                    ? undefined
                    : "Type a positive number of US dollars.",
              }),
            ),
      );
    }
  }
  for (const slot of slots)
    if (!budgets.has(slot.name)) budgets.set(slot.name, defaultBudget(slot));

  // 10. The orders example.
  let example = flags.example ?? file.example;
  if (example === undefined && prompt) {
    example = await prompt.confirm(
      "Add the orders example?\nA domain with an API and a worker to learn from (design.md section 8).",
      false,
    );
  }
  example ??= false;

  if (missing.length > 0 && deps.needsConfirmation && !flags.yes) {
    missing.push(["--yes", "create without asking (or --dry-run to only show what it would do)"]);
  }
  if (missing.length > 0) throw new MissingAnswers(missing);

  const account = (slot: Slot) => (slot.later ? undefined : slot.account);
  const answers: LaunchwayAnswers = {
    name: name as string,
    region,
    github: github as NonNullable<typeof github>,
    devops: {
      ...(account(devopsSlot) === undefined ? {} : { account: account(devopsSlot) }),
      alertEmail: emails.get("devops") as string,
      budgetUsd: budgets.get("devops") as number,
    },
    environments: slots.slice(1).map((slot): EnvironmentAnswers => {
      return {
        name: slot.name,
        ...(production.includes(slot.name) ? { production: true } : {}),
        ...(approvals.includes(slot.name) ? { approvalBefore: true } : {}),
        ...(account(slot) === undefined ? {} : { account: account(slot) }),
        alertEmail: emails.get(slot.name) as string,
        budgetUsd: budgets.get(slot.name) as number,
      };
    }),
    codeowners: codeowners as string[],
    example,
  };
  const problems = validateAnswers(answers);
  if (problems.length > 0) {
    throw new UsageError(
      ["The answers can't be used:", ...problems.map((problem) => `  - ${problem}`)].join("\n"),
    );
  }
  const chosen: Record<string, string> = {};
  for (const slot of slots) if (slot.profile !== undefined) chosen[slot.name] = slot.profile;
  return { answers, profiles: chosen, ...(productionDefaulted ? { productionDefaulted } : {}) };
}

/** `a`, `a and b`, `a, b and c`. */
function listed(items: readonly string[]): string {
  return items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/** Flags that name an account must name devops or one of the environments. */
function checkSlotNames(
  flags: Flags,
  environments: readonly string[],
  slotNames: readonly string[],
) {
  const checks: [string, ReadonlyMap<string, unknown>, readonly string[]][] = [
    ["--account", flags.accounts, environments],
    ["--profile", flags.profiles, environments],
    ["--alert-email", flags.alertEmails, slotNames],
    ["--budget", flags.budgets, slotNames],
  ];
  for (const [flag, map, valid] of checks) {
    for (const key of map.keys()) {
      if (!valid.includes(key)) {
        throw new UsageError(
          key === "devops" && flag !== "--alert-email" && flag !== "--budget"
            ? `${flag} devops=…: use ${flag === "--account" ? "--devops-account" : "--devops-profile"} for the devops account.`
            : `${flag} ${key}=…: ${key} is not ${valid === environments ? "an environment" : "an account"} here (${valid.join(", ")}).`,
        );
      }
    }
  }
}

function accountProblem(text: string, slot: Slot, slots: readonly Slot[]): string | undefined {
  if (text === "later") {
    return slot.allowLater
      ? undefined
      : "Only devops and the first two environments may be left for later: type the 12-digit ID.";
  }
  if (!ACCOUNT_ID.test(text)) return "An account ID has 12 digits.";
  const other = slots.find((s) => s !== slot && s.account === text);
  if (other !== undefined)
    return `Account ${text} is already ${other.name}'s; each account must be different.`;
  return undefined;
}

/** Asks for one account: a profile from the list (likely ones first), an account ID, or later. */
async function askAccount(
  prompt: Prompt,
  slot: Slot,
  slots: readonly Slot[],
  profiles: readonly Profile[],
  environments: readonly string[],
): Promise<void> {
  const others = ["devops", ...environments].filter((name) => name !== slot.name);
  const { ranked, likely } = rankProfiles(profiles, slot.name, others, (profile) =>
    slots.some(
      (s) =>
        s !== slot &&
        (s.profile === profile.name ||
          (profile.account !== undefined && s.account === profile.account)),
    ),
  );
  type Pick = { kind: "profile"; profile: Profile } | { kind: "id" } | { kind: "later" };
  const width = Math.max(0, ...ranked.map((profile) => profile.name.length));
  const byProfile = new Map<Profile, Pick>(
    ranked.map((profile) => [profile, { kind: "profile", profile }]),
  );
  const typed: Pick = { kind: "id" };
  const later: Pick = { kind: "later" };
  const options: Option<Pick>[] = [
    ...ranked.map((profile) => ({
      value: byProfile.get(profile) as Pick,
      label: profileLabel(profile, width),
      ...(profile === likely ? { hint: "likely match" } : {}),
    })),
    { value: typed, label: "Enter an account ID", hint: "for an account without a profile here" },
    ...(slot.allowLater
      ? [
          {
            value: later,
            label: "Later",
            hint: "a placeholder ID until you fill it in",
          },
        ]
      : []),
  ];
  const initial =
    likely !== undefined ? byProfile.get(likely) : slot.allowLater ? later : undefined;
  const what = slot.index === 0 ? "devops (it runs the pipelines)" : slot.name;
  const pick = await prompt.select(`AWS account for ${what}`, options, initial);
  if (pick.kind === "profile") {
    slot.profile = pick.profile.name;
    if (pick.profile.account !== undefined) slot.account = pick.profile.account;
  } else if (pick.kind === "later") {
    slot.later = true;
  } else {
    slot.account = await prompt.text(`Account ID for ${slot.name}`, {
      placeholder: "12 digits",
      check: (text) =>
        text === "later" ? "An account ID has 12 digits." : accountProblem(text, slot, slots),
    });
  }
}

/** Reads an --answers file: JSON, an object. The values are checked like the other answers. */
export function readAnswersFile(file: string): Partial<AnswersFile> {
  if (!existsSync(file)) {
    throw new UsageError(`--answers ${file}: the file doesn't exist.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new UsageError(`--answers ${file}: not valid JSON (${(error as Error).message}).`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new UsageError(
      `--answers ${file}: must be a JSON object, as create-launchway --print-answers writes it.`,
    );
  }
  const value = parsed as Partial<AnswersFile>;
  if (value.environments !== undefined && !Array.isArray(value.environments)) {
    throw new UsageError(`--answers ${file}: "environments" must be a list.`);
  }
  // What decides approvals and production is carried through exactly, or the file is refused:
  // a value that can't be read is never dropped or guessed.
  (value.environments ?? []).forEach((env: unknown, i) => {
    if (env === null || typeof env !== "object" || Array.isArray(env)) {
      throw new UsageError(`--answers ${file}: environments[${i}] must be an object.`);
    }
    const entry = env as Record<string, unknown>;
    const label = `environments[${i}]${typeof entry.name === "string" ? ` (${entry.name})` : ""}`;
    if (typeof entry.name !== "string") {
      throw new UsageError(`--answers ${file}: ${label}: "name" must be a string.`);
    }
    for (const field of ["production", "approvalBefore"] as const) {
      if (entry[field] !== undefined && typeof entry[field] !== "boolean") {
        throw new UsageError(
          `--answers ${file}: ${label}: "${field}" must be true or false, not ${JSON.stringify(entry[field])}.`,
        );
      }
    }
    if (entry.production === false) {
      throw new UsageError(
        `--answers ${file}: ${label}: "production" can only be true; leave it out of environments that are not production.`,
      );
    }
  });
  return value;
}

/** Why `<cwd>/<name>` can't be created: it exists and isn't an empty folder. */
export function targetProblem(target: string): string | undefined {
  if (!existsSync(target)) return undefined;
  let entries: string[];
  try {
    entries = readdirSync(target);
  } catch {
    return `${target} exists and is not a folder. Fix: choose another name, or run create-launchway in another folder.`;
  }
  return entries.length === 0
    ? undefined
    : `${target} already exists and is not empty. Fix: choose another name, or move that folder away.`;
}
