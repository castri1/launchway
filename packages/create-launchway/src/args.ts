/** The command line of `create-launchway`: flags, read with `node:util`'s parseArgs. */
import { parseArgs } from "node:util";

export const USAGE = `Usage: create-launchway <name> [options]

Creates a new Launchway repository in ./<name>. Asks what it needs on a terminal; without one,
every answer must come from flags or --answers, and a missing one fails (exit code 2) with the
flags to add.

Environments and accounts:
  --environments <list>            Environments in deployment order, comma-separated.
                                   Default: staging,prod. Also: dev,qa,staging,prod, or
                                   dev,qa,staging,sandbox,prod.
  --production <env>               The production environment. Default: the one named prod
                                   or production (both, when both are there), else the last.
                                   It always needs approval before it deploys. Replaces the
                                   production marks of an --answers file.
  --approval <env>                 Another environment that needs approval before it
                                   deploys. Repeatable. Default: none. Replaces the approvals
                                   of an --answers file.
  --devops-profile <profile>       The AWS profile of the devops account (the pipelines).
  --devops-account <id|later>      The devops account ID, or "later" to fill it in later.
  --profile <env>=<profile>        The AWS profile of an environment's account. Repeatable.
  --account <env>=<id|later>       An environment's account ID, or "later" (only the first two
                                   environments). Repeatable.
  --region <region>                The region of every account. Default: the devops profile's
                                   region, else us-east-1.
  --skip-sign-in-check             Don't check that each profile can sign in.

Repository:
  --github <owner>/<repo>          The GitHub repository that will hold the code.
  --codeowner <@handle>            A platform owner for .github/CODEOWNERS, such as
                                   @acme/platform. Repeatable.
  --alert-email <email>            Where every account's alerts and budget emails go.
  --alert-email <account>=<email>  The same for one account (devops or an environment).
  --budget <account>=<usd>         An account's monthly budget. Default: devops 20, others 50.
  --example / --no-example         Add the orders example (design.md section 8). Default: no.

Running:
  --answers <file.json>            Read the answers from a file (what --print-answers writes);
                                   flags override it, each flag replacing what the file says
                                   for it.
  --print-answers                  Print the collected answers as JSON and exit; create nothing.
  --dry-run                        Show the summary and what it would create; write nothing.
  --yes                            Create without asking for confirmation.
  --verbose                        Also show the details: AWS's and gh's own messages, each
                                   command as it runs, the dry run's files and answers.
  -h, --help                       Show this help.
  -v, --version                    Show the version.

Nothing that costs money is turned on. AWS profiles are read from ~/.aws/config (or
AWS_CONFIG_FILE); credentials are never read. Packages come from the registry in
npm_config_registry, if set.

Example, without prompts:
  create-launchway acme-platform --github acme/acme-platform --codeowner @acme/platform \\
    --alert-email aws-alerts@example.com --devops-profile acme-devops \\
    --profile staging=acme-staging --account prod=later --yes`;

export class UsageError extends Error {}

/** A GitHub user or organization name, and a repository name. */
export const GITHUB_OWNER = /^[A-Za-z0-9][A-Za-z0-9-]*$/;
export const GITHUB_REPO = /^[A-Za-z0-9._-]+$/;

/** Why `owner`/`repo` can't name a GitHub repository, if it can't. */
export function githubProblem(owner: unknown, repo: unknown): string | undefined {
  if (typeof owner !== "string" || !GITHUB_OWNER.test(owner)) {
    return `"${String(owner)}" is not a GitHub user or organization name.`;
  }
  if (typeof repo !== "string" || !GITHUB_REPO.test(repo)) {
    return `"${String(repo)}" is not a GitHub repository name, such as acme-platform.`;
  }
  return undefined;
}

export interface Flags {
  readonly name?: string;
  readonly environments?: string[];
  readonly production?: string;
  /** `--approval <env>`, in the order given. */
  readonly approvals?: string[];
  readonly devopsProfile?: string;
  readonly devopsAccount?: string;
  /** `--account <env>=<id|later>`, by environment. */
  readonly accounts: ReadonlyMap<string, string>;
  /** `--profile <env>=<profile>`, by environment. */
  readonly profiles: ReadonlyMap<string, string>;
  readonly region?: string;
  readonly skipSignInCheck: boolean;
  readonly github?: { owner: string; repo: string };
  readonly codeowners?: string[];
  /** `--alert-email <email>`. */
  readonly alertEmail?: string;
  /** `--alert-email <account>=<email>`, by account. */
  readonly alertEmails: ReadonlyMap<string, string>;
  readonly budgets: ReadonlyMap<string, number>;
  readonly example?: boolean;
  readonly answers?: string;
  readonly printAnswers: boolean;
  readonly dryRun: boolean;
  readonly yes: boolean;
  readonly verbose: boolean;
  readonly help: boolean;
  readonly version: boolean;
}

const OPTIONS = {
  environments: { type: "string" },
  production: { type: "string" },
  approval: { type: "string", multiple: true },
  "devops-profile": { type: "string" },
  "devops-account": { type: "string" },
  profile: { type: "string", multiple: true },
  account: { type: "string", multiple: true },
  region: { type: "string" },
  "skip-sign-in-check": { type: "boolean" },
  github: { type: "string" },
  codeowner: { type: "string", multiple: true },
  "alert-email": { type: "string", multiple: true },
  budget: { type: "string", multiple: true },
  example: { type: "boolean" },
  answers: { type: "string" },
  "print-answers": { type: "boolean" },
  "dry-run": { type: "boolean" },
  yes: { type: "boolean", short: "y" },
  verbose: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
} as const;

/** Splits `<key>=<value>` flags into a map; `flag` names the flag in errors. */
function pairs(values: readonly string[] | undefined, flag: string, what: string) {
  const map = new Map<string, string>();
  for (const value of values ?? []) {
    const match = /^([^=\s]+)=(.+)$/.exec(value);
    if (!match) {
      throw new UsageError(
        `${flag} "${value}" must be ${flag} <${what}>, such as ${flag} staging=…`,
      );
    }
    map.set(match[1] as string, (match[2] as string).trim());
  }
  return map;
}

function read(argv: readonly string[]) {
  try {
    return parseArgs({
      args: [...argv],
      options: OPTIONS,
      allowPositionals: true,
      allowNegative: true,
      strict: true,
    });
  } catch (error) {
    throw new UsageError(
      `${(error as Error).message}. Run create-launchway --help for the options.`,
    );
  }
}

/** Reads the command line. Throws `UsageError` with what to change. */
export function parseFlags(argv: readonly string[]): Flags {
  const { values, positionals } = read(argv);
  if (positionals.length > 1) {
    throw new UsageError(
      `Give one name, not ${positionals.length} (${positionals.join(" ")}). Run create-launchway --help.`,
    );
  }

  let github: Flags["github"];
  if (values.github !== undefined) {
    const [owner, repo, ...rest] = values.github.split("/");
    if (
      owner === undefined ||
      repo === undefined ||
      rest.length > 0 ||
      githubProblem(owner, repo)
    ) {
      throw new UsageError(
        `--github "${values.github}" must be <owner>/<repo>, such as --github acme/acme-platform.`,
      );
    }
    github = { owner, repo };
  }

  const budgets = new Map<string, number>();
  for (const [account, text] of pairs(values.budget, "--budget", "account>=<usd")) {
    const usd = Number(text);
    if (!(Number.isFinite(usd) && usd > 0)) {
      throw new UsageError(
        `--budget ${account}=${text}: the budget must be a positive number of US dollars, such as --budget ${account}=50.`,
      );
    }
    budgets.set(account, usd);
  }

  let alertEmail: string | undefined;
  const perAccount: string[] = [];
  for (const value of values["alert-email"] ?? []) {
    // An email address has no "=" before its "@" in practice; `<account>=<email>` always does.
    if (/^[a-z][a-z0-9-]*=/.test(value)) perAccount.push(value);
    else if (alertEmail !== undefined) {
      throw new UsageError(
        `--alert-email was given twice without an account (${alertEmail}, ${value}). Fix: give one address for all, or --alert-email <account>=<email> for each.`,
      );
    } else alertEmail = value.trim();
  }

  const environments =
    values.environments === undefined
      ? undefined
      : values.environments
          .split(",")
          .map((name) => name.trim())
          .filter((name) => name !== "");

  return {
    ...(positionals[0] === undefined ? {} : { name: positionals[0] }),
    ...(environments === undefined ? {} : { environments }),
    ...(values.production === undefined ? {} : { production: values.production.trim() }),
    ...(values.approval === undefined
      ? {}
      : { approvals: values.approval.map((name) => name.trim()) }),
    ...(values["devops-profile"] === undefined ? {} : { devopsProfile: values["devops-profile"] }),
    ...(values["devops-account"] === undefined ? {} : { devopsAccount: values["devops-account"] }),
    accounts: pairs(values.account, "--account", "env>=<id|later"),
    profiles: pairs(values.profile, "--profile", "env>=<profile"),
    ...(values.region === undefined ? {} : { region: values.region }),
    skipSignInCheck: values["skip-sign-in-check"] === true,
    ...(github === undefined ? {} : { github }),
    ...(values.codeowner === undefined ? {} : { codeowners: values.codeowner }),
    ...(alertEmail === undefined ? {} : { alertEmail }),
    alertEmails: pairs(perAccount, "--alert-email", "account>=<email"),
    budgets,
    ...(values.example === undefined ? {} : { example: values.example }),
    ...(values.answers === undefined ? {} : { answers: values.answers }),
    printAnswers: values["print-answers"] === true,
    dryRun: values["dry-run"] === true,
    yes: values.yes === true,
    verbose: values.verbose === true,
    help: values.help === true,
    version: values.version === true,
  };
}
