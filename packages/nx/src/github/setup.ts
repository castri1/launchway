/**
 * `pnpm github:setup [--dry-run] [--yes]` (`launchway github setup`): puts a Launchway repository
 * on GitHub and protects its `main`, with the GitHub CLI, in three steps:
 *
 * 1. **Create the repository and push**: `gh repo create <owner>/<repo> --private --source .
 *    --push` when it doesn't exist; an empty one gets the remote and the push; one that already
 *    has this code (origin points to it) is left alone.
 * 2. **Trust its numeric IDs**: when GitHub signs the repository's OIDC tokens with the immutable
 *    subject, writes `devops.github.ids` into platform/config/environments.ts, formats it,
 *    checks it by loading the config again, commits and pushes, before `main` is protected
 *    (afterwards a push to main is refused). It pushes only when local main is GitHub's main
 *    plus that commit.
 * 3. **Protect main**: creates the ruleset named `main` (`MAIN_RULESET_JSON`); one that is
 *    already there is compared, and updated only on a person's yes.
 *
 * Each step says what it does and asks first (`--yes` asks nothing; `--dry-run` runs only
 * read-only `gh` and `git` calls and says what it would do). A step already done is skipped, so
 * running it again is safe. It never calls AWS, never reads or prints a token (`gh auth status`'s
 * output is not shown), never force-pushes and never deletes anything. Every command goes
 * through `Run`, so the tests replace gh and git with a fake.
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type GitHubRepository, MAIN_RULESET_JSON, MAIN_RULESET_WHY } from "@launchway/config";
import { addGitHubIds, ENVIRONMENTS_FILE, type GitHubIds, idsEntry } from "./config-file.ts";
import { rulesetDifferences } from "./ruleset.ts";
import type { SetupUi } from "./ui.ts";

export const USAGE = `Usage: pnpm github:setup [--dry-run] [--yes]
       (the same as: pnpm exec launchway github setup)

Puts this repository on GitHub and protects its main branch, with the GitHub CLI (gh), in
three steps. The repository is devops.github in platform/config/environments.ts.

  1. Create the repository and push: gh repo create <owner>/<repo> --private --source . --push,
     when it doesn't exist yet. It is private; you can change that in its settings on GitHub.
  2. Trust its numeric IDs: when GitHub signs its OIDC tokens with the immutable subject, the
     pipelines' role must trust the IDs. Writes devops.github.ids in
     platform/config/environments.ts, commits and pushes, before main is protected.
  3. Protect main: creates the ruleset named main (changes only through pull requests a code
     owner approves, no force push, no deletion).

Each step says what it will do and asks first. A step already done is skipped, so it is safe
to run again. It never calls AWS, never force-pushes and never deletes anything.

Options:
  --dry-run   Show what each step would do; run only read-only gh and git commands
  --yes       Ask nothing (for scripts). A ruleset named main that differs from Launchway's is
              shown and left as it is (exit code 1): only a person's yes updates it
  --help, -h  Show this

Needs gh, signed in (gh auth login). Exit codes: 0 done or nothing to do, 1 a step failed or is
left to do by hand, 2 wrong usage or no terminal to ask on, 130 stopped with Ctrl+C.`;

export class SetupUsageError extends Error {}

export interface SetupOptions {
  readonly dryRun: boolean;
  readonly yes: boolean;
}

/** The options after `launchway github setup`, or "help". */
export function parseSetupArgs(argv: readonly string[]): SetupOptions | "help" {
  if (argv.some((arg) => arg === "--help" || arg === "-h")) return "help";
  const [command, ...rest] = argv;
  if (command !== "setup") {
    throw new SetupUsageError(
      command === undefined
        ? "say what to do: launchway github setup"
        : `unknown command "${command}": the one command is launchway github setup`,
    );
  }
  let dryRun = false;
  let yes = false;
  for (const arg of rest) {
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "--yes" || arg === "-y") yes = true;
    else throw new SetupUsageError(`unknown option ${arg}`);
  }
  return { dryRun, yes };
}

/** Why it refuses to run without a terminal, `--yes` or `--dry-run`. */
export const NO_TERMINAL =
  "there is no terminal to ask on. Pass --yes to run every step without asking, or --dry-run to see what it would do.";

export interface RunResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunOptions {
  /** Written to the command's standard input. */
  readonly input?: string;
  /** Shows the command's output as it comes (a push), besides capturing it. */
  readonly show?: boolean;
}

/** Runs a command in the repository's root, without a shell; 127 when it can't start. */
export type Run = (
  command: string,
  args: readonly string[],
  options?: RunOptions,
) => Promise<RunResult>;

export interface SetupDeps {
  readonly root: string;
  /** `devops.github` of the repository's config. */
  readonly github: GitHubRepository;
  readonly run: Run;
  readonly ui: SetupUi;
  /** Whether there is a terminal to ask on (stdin and stdout). */
  readonly interactive: boolean;
  /**
   * Loads the repository's config again, fresh (not from the module cache), and returns its
   * `devops.github.ids`: step 2 checks what it wrote with it.
   */
  readonly readIds: () => Promise<GitHubIds | undefined>;
}

export const IDS_COMMIT_MESSAGE = "Trust the repository's numeric IDs";

const GH_MISSING =
  "The GitHub CLI (gh) is not installed, or not on PATH. Install it from https://cli.github.com (on macOS: brew install gh), sign in with gh auth login, then run pnpm github:setup again.";

const firstLine = (text: string) =>
  text
    .trim()
    .split("\n")
    .find((line) => line.trim() !== "")
    ?.trim() ?? "";

/** The command as a person would type it. */
const commandLine = (command: string, args: readonly string[]) =>
  [command, ...args]
    .map((arg) => (/^[\w@%+=:,./<>-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`))
    .join(" ");

/** GitHub refused a feature of the owner's plan: rulesets on a private repository, on Free. */
export const isPlanError = (stderr: string) =>
  /Upgrade to GitHub Pro|make this repository public to enable/i.test(stderr);

/** GitHub refused for lack of rights (it answers 404 for what an account may not see). */
const isPermissionError = (stderr: string) =>
  /HTTP 403|HTTP 404|Must have admin rights|Resource not accessible/i.test(stderr);

/** A GitHub owner or repository name: letters, digits, `-`, `_` and `.`. */
const GITHUB_NAME = /^[A-Za-z0-9_.-]+$/;

/** `owner/repo` lowercased, from the two parts of a path, or undefined. */
function ownerAndRepo(owner: string | undefined, repo: string | undefined): string | undefined {
  const name = repo?.replace(/\.git$/i, "");
  if (owner === undefined || name === undefined || name === "") return undefined;
  if (!GITHUB_NAME.test(owner) || !GITHUB_NAME.test(name)) return undefined;
  return `${owner}/${name}`.toLowerCase();
}

/**
 * The owner and name a git remote URL points to on github.com, lowercased; undefined for any
 * other host (lookalikes such as `evilgithub.com` or `github.com.example.net` included) or any
 * other shape. Accepts `https://`, `ssh://` and `git://` URLs whose host is exactly github.com
 * (with or without a user and a port), and the scp-like `github.com:owner/repo.git`, with or
 * without a user before the host.
 */
export function remoteRepository(url: string): string | undefined {
  const text = url.trim();
  const scp = /^(?:[^@/\s:]+@)?github\.com:([^/\s]+)\/([^/\s]+?)\/?$/i.exec(text);
  if (scp !== null) return ownerAndRepo(scp[1], scp[2]);
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    return undefined;
  }
  if (!["https:", "ssh:", "git:"].includes(parsed.protocol)) return undefined;
  if (parsed.hostname.toLowerCase() !== "github.com") return undefined;
  if (parsed.search !== "" || parsed.hash !== "") return undefined;
  const parts = parsed.pathname.replace(/^\/+/, "").replace(/\/+$/, "").split("/");
  return parts.length === 2 ? ownerAndRepo(parts[0], parts[1]) : undefined;
}

/**
 * A remote URL as it may be shown: `github.com/owner/repo`, or only the host for anything else.
 * Never the user, password or token a URL can carry (`https://user:token@host/…`).
 */
export function shownRemote(url: string): string {
  const repository = remoteRepository(url);
  if (repository !== undefined) return `github.com/${repository}`;
  try {
    const host = new URL(url.trim()).hostname;
    if (host !== "") return `a repository on ${host}`;
  } catch {
    // Not a URL: maybe scp-like (user@host:path), or a local path.
  }
  const scpHost = /^(?:[^@/\s]+@)?([^:/\s@]+):/.exec(url.trim())?.[1];
  return scpHost === undefined
    ? "an address that isn't on github.com"
    : `a repository on ${scpHost}`;
}

/** What the steps found about the repository on GitHub. */
interface Remote {
  exists: boolean;
  empty: boolean;
  /** ADMIN, MAINTAIN, WRITE, TRIAGE or READ. */
  permission: string;
  url: string;
  sshUrl: string;
}

/** The ruleset named main, when the repository has one. */
interface MainRuleset {
  readonly id: number;
}

const CAN_PUSH = ["ADMIN", "MAINTAIN", "WRITE"];

/**
 * Lists the IDs of the repository's own rulesets named main, every page of them. Without
 * includes_parents=false the list has the organization's rulesets too, which this mustn't
 * compare or change.
 */
const RULESETS_LIST = (name: string): string[] => [
  "api",
  "--paginate",
  `repos/${name}/rulesets?includes_parents=false&per_page=100`,
  "--jq",
  '.[] | select(.name == "main") | .id',
];

/**
 * Runs the three steps. Returns the exit code: 0 done (or nothing to do, or a step declined),
 * 1 something failed or is left to do by hand, 2 no terminal to ask on.
 */
export async function setupGitHub(options: SetupOptions, deps: SetupDeps): Promise<number> {
  const { ui, run, github } = deps;
  if (!options.dryRun && !options.yes && !deps.interactive) {
    ui.error(NO_TERMINAL);
    return 2;
  }
  const name = `${github.owner}/${github.repo}`;
  ui.intro(`pnpm github:setup: ${name}${options.dryRun ? " (dry run: nothing changes)" : ""}`);

  const capture = run;
  /** A command that changes something: shown, then run; false (with the error) when it fails. */
  const change = async (command: string, args: readonly string[], runOptions: RunOptions = {}) => {
    ui.info(`$ ${commandLine(command, args)}`);
    const result = await run(command, args, { show: true, ...runOptions });
    if (result.status !== 0) {
      ui.error(
        `${commandLine(command, args)} failed (exit code ${result.status})${firstLine(result.stderr) === "" ? "." : `: ${firstLine(result.stderr)}`}`,
      );
      return false;
    }
    return true;
  };
  /** Asks, unless --yes. */
  const agree = async (question: string) => options.yes || ui.confirm(question, true);

  // gh, signed in to github.com (main.ts pins GH_HOST to it, so a GitHub Enterprise host set for
  // other work can't send the steps elsewhere). `gh auth status` prints the account and a masked
  // token: never shown.
  if ((await capture("gh", ["--version"])).status !== 0) {
    ui.error(GH_MISSING);
    return 1;
  }
  if ((await capture("gh", ["auth", "status", "--hostname", "github.com"])).status !== 0) {
    ui.error(
      "gh is not signed in to github.com (gh auth status --hostname github.com failed). Run gh auth login --hostname github.com, then pnpm github:setup again.",
    );
    return 1;
  }

  // This folder's git state.
  const branch = (await capture("git", ["branch", "--show-current"])).stdout.trim();
  const head = await capture("git", ["rev-parse", "--verify", "--quiet", "HEAD"]);
  const committed = head.status === 0 && head.stdout.trim() !== "";
  const originResult = await capture("git", ["remote", "get-url", "origin"]);
  const origin = originResult.status === 0 ? originResult.stdout.trim() : undefined;
  // `git push` uses origin's push URLs (pushurl), which can differ from the fetch URL: each of
  // them must be the repository too.
  const pushResult = await capture("git", ["remote", "get-url", "--push", "--all", "origin"]);
  const pushUrls =
    pushResult.status === 0
      ? pushResult.stdout
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line !== "")
      : [];
  const isThis = (url: string) => remoteRepository(url) === name.toLowerCase();
  const wrongPushUrl = pushUrls.find((url) => !isThis(url));
  const originIsThis = () => origin !== undefined && isThis(origin) && wrongPushUrl === undefined;
  /** Whether `git push origin main` reaches the repository: origin is set to it. */
  let originReady = originIsThis();

  // The repository on GitHub.
  const view = await capture("gh", [
    "repo",
    "view",
    name,
    "--json",
    "isEmpty,viewerPermission,url,sshUrl",
  ]);
  const remote: Remote = { exists: false, empty: true, permission: "", url: "", sshUrl: "" };
  if (view.status === 0) {
    try {
      const parsed = JSON.parse(view.stdout) as Record<string, unknown>;
      remote.exists = true;
      remote.empty = parsed.isEmpty === true;
      remote.permission =
        typeof parsed.viewerPermission === "string" ? parsed.viewerPermission : "";
      remote.url = typeof parsed.url === "string" ? parsed.url : `https://github.com/${name}`;
      remote.sshUrl = typeof parsed.sshUrl === "string" ? parsed.sshUrl : "";
    } catch {
      ui.error(`gh repo view ${name} didn't return JSON. Check gh with gh repo view ${name}.`);
      return 1;
    }
  } else if (!/Could not resolve to a Repository/i.test(view.stderr)) {
    ui.error(
      `gh couldn't look up ${name}: ${firstLine(view.stderr) || `exit code ${view.status}`}. Check the network and gh auth status, then run it again.`,
    );
    return 1;
  }

  let problems = 0;
  const skipped: string[] = [];

  // 1. The repository and the push.
  ui.step("1. Create the repository on GitHub and push");
  ui.info(
    `GitHub holds the code the pipelines build. This creates ${name} as a private repository from this folder and pushes main; you can make it public later in its settings on GitHub.`,
  );
  const needsMain = (): boolean => {
    if (!committed) {
      ui.error(
        "There is no commit to push yet. Make the first commit (git add -A && git commit -m 'Initial commit'), then run pnpm github:setup again.",
      );
      return false;
    }
    if (branch !== "main") {
      ui.error(
        `This folder is on ${branch === "" ? "no branch" : `branch ${branch}`}, not main. Switch to main (git switch main), then run pnpm github:setup again.`,
      );
      return false;
    }
    return true;
  };
  const wrongOrigin = () =>
    ui.error(
      origin !== undefined && isThis(origin) && wrongPushUrl !== undefined
        ? `The git remote origin fetches from ${name} but pushes to ${shownRemote(wrongPushUrl)}. Fix its push URL (git remote set-url --push origin <url>, or remove pushurl from .git/config), then run pnpm github:setup again.`
        : `The git remote origin points to ${shownRemote(origin ?? "")}, not to ${name}. Fix origin (git remote set-url origin <url>) or devops.github in ${ENVIRONMENTS_FILE}, then run pnpm github:setup again.`,
    );

  if (origin !== undefined && !originIsThis()) {
    wrongOrigin();
    return 1;
  }
  if (remote.exists && !remote.empty && originIsThis()) {
    ui.success(`Already done: ${name} is on GitHub, and origin points to it.`);
  } else if (remote.exists && !remote.empty) {
    // On GitHub with commits, but this folder has no origin: only add it when GitHub's main is
    // this folder's main. Anything else would mean merging or overwriting history.
    // Through gh, signed in: git over HTTPS could ask for a password on a private repository.
    const remoteMain = await capture("gh", [
      "api",
      `repos/${name}/git/ref/heads/main`,
      "--jq",
      ".object.sha",
    ]);
    const remoteHead = remoteMain.stdout.trim();
    if (remoteMain.status !== 0 || remoteHead === "" || remoteHead !== head.stdout.trim()) {
      ui.error(
        `${name} already exists on GitHub with commits that aren't this folder's main, so nothing is pushed (this never force-pushes). If this folder should be that repository, clone it instead; otherwise choose another name in devops.github in ${ENVIRONMENTS_FILE}.`,
      );
      return 1;
    }
    const add = ["remote", "add", "origin", await remoteUrl(remote, capture)];
    if (options.dryRun) {
      ui.info(`${name} already holds this folder's main. Would run: ${commandLine("git", add)}`);
    } else if (await agree(`${name} already holds this folder's main. Add it as origin?`)) {
      if (!(await change("git", add))) return 1;
      originReady = true;
    } else {
      skipped.push("1");
    }
  } else {
    // Missing, or empty: create it (gh adds origin and pushes), or push to it.
    if (!needsMain()) return 1;
    if (remote.exists && !CAN_PUSH.includes(remote.permission)) {
      ui.error(
        `Your GitHub account can't push to ${name} (permission: ${remote.permission || "none"}). Ask an admin of ${github.owner} for write access (admin, to protect main).`,
      );
      return 1;
    }
    const commands: [string, string[]][] = remote.exists
      ? [
          ...(origin === undefined
            ? [
                ["git", ["remote", "add", "origin", await remoteUrl(remote, capture)]] as [
                  string,
                  string[],
                ],
              ]
            : []),
          ["git", ["push", "--set-upstream", "origin", "main"]],
        ]
      : originIsThis()
        ? [
            ["gh", ["repo", "create", name, "--private"]],
            ["git", ["push", "--set-upstream", "origin", "main"]],
          ]
        : [["gh", ["repo", "create", name, "--private", "--source", ".", "--push"]]];
    const count = Number((await capture("git", ["rev-list", "--count", "HEAD"])).stdout.trim());
    const pushed =
      Number.isInteger(count) && count > 0
        ? ` This pushes main's ${count === 1 ? "one commit" : `${count} commits`} (git log --oneline main).`
        : "";
    const what = remote.exists
      ? `${name} exists on GitHub and is empty.${pushed}`
      : `${name} doesn't exist on GitHub yet.${pushed}`;
    if (options.dryRun) {
      ui.block(
        commands.map(([command, args]) => commandLine(command, args)),
        `${what} Would run:`,
      );
    } else if (
      await agree(
        remote.exists
          ? `${what} Push this folder's main to it?`
          : `${what} Create it (private) and push main?`,
      )
    ) {
      for (const [command, args] of commands) {
        if (!(await change(command, args))) return 1;
      }
      ui.success(`${name} is on GitHub, with this folder's main.`);
      originReady = true;
      if (!remote.exists) remote.permission = "ADMIN"; // Whoever creates a repository administers it.
      remote.exists = true;
      remote.empty = false;
    } else {
      skipped.push("1");
    }
  }

  const onGitHub = remote.exists;
  /** A step that needs the repository on GitHub, when it isn't there (yet). */
  const later = (check: string, what: string) => {
    if (options.dryRun) ui.block([check], `Would check ${what}, once ${name} exists on GitHub:`);
    else ui.info(`Needs ${name} on GitHub first (step 1): run pnpm github:setup again once it is.`);
  };

  // The ruleset named main, if any: step 2 can't push to a protected main, and step 3 creates it.
  let rulesets: { list: MainRuleset | undefined; error?: string } | undefined;
  const mainRuleset = async () => {
    if (rulesets !== undefined) return rulesets;
    const listed = await capture("gh", RULESETS_LIST(name));
    if (listed.status !== 0) {
      rulesets = { list: undefined, error: listed.stderr };
      return rulesets;
    }
    // One ID per line, from every page; the repository's own rulesets only (no organization's).
    const ids = listed.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
    const id = Number(ids[0]);
    if (ids.length > 0 && !(Number.isInteger(id) && /^\d+$/.test(ids[0] ?? ""))) {
      rulesets = { list: undefined, error: "gh api returned no ruleset ID" };
    } else {
      rulesets = { list: ids.length === 0 ? undefined : { id } };
    }
    return rulesets;
  };

  /** The IDs are needed but not on GitHub's main yet: protecting main now would lock them out. */
  let idsPending = false;
  /** Whether a person said no to step 2 (then leaving main unprotected is their choice). */
  let idsDeclined = false;
  /** Whether main ends protected the way Launchway sets it. */
  let protectedAsExpected = false;
  /** Whether a ruleset main is there but differs from Launchway's. */
  let rulesetDiffers = false;

  // 2. The numeric IDs.
  ui.step("2. Trust the repository's numeric IDs, if GitHub needs them");
  ui.info(
    `The pipelines' role in AWS trusts GitHub's sign-in (OIDC) tokens for ${name}. When GitHub names the repository in them by its numeric IDs (the immutable subject), the IDs must be in devops.github.ids in ${ENVIRONMENTS_FILE}, committed before main is protected.`,
  );
  const subPath = `repos/${name}/actions/oidc/customization/sub`;
  if (!onGitHub) {
    later(`gh api ${subPath}`, "whether its tokens use the immutable subject");
  } else {
    const subject = await capture("gh", ["api", subPath]);
    let immutable: boolean | undefined;
    try {
      if (subject.status === 0) {
        immutable =
          (JSON.parse(subject.stdout) as { use_immutable_subject?: unknown })
            .use_immutable_subject === true;
      }
    } catch {
      // Reported below.
    }
    if (immutable === undefined) {
      ui.error(
        `gh couldn't read ${name}'s OIDC settings (gh api ${subPath}: ${firstLine(subject.stderr) || "no JSON"}). Run the step again later, or check by hand: when use_immutable_subject is true, add the IDs as devops.github.ids.`,
      );
      problems++;
    } else if (!immutable) {
      if (github.ids === undefined) {
        ui.success(
          `Nothing to do: ${name}'s tokens name it by owner and name, so the role trusts it by name.`,
        );
      } else {
        ui.warn(
          `${ENVIRONMENTS_FILE} sets devops.github.ids, but ${name}'s tokens name it by owner and name (no immutable subject), so the pipelines' role wouldn't trust them. Remove ids from devops.github, in a pull request.`,
        );
        problems++;
      }
    } else {
      const found = await capture("gh", [
        "api",
        `repos/${name}`,
        "--jq",
        "{owner: .owner.id, repo: .id}",
      ]);
      let ids: GitHubIds | undefined;
      try {
        const parsed = JSON.parse(found.stdout) as { owner?: unknown; repo?: unknown };
        if (
          found.status === 0 &&
          typeof parsed.owner === "number" &&
          typeof parsed.repo === "number"
        ) {
          ids = { owner: parsed.owner, repo: parsed.repo };
        }
      } catch {
        // Reported below.
      }
      if (ids === undefined) {
        ui.error(
          `${name}'s tokens use the immutable subject, but gh couldn't read its IDs (${firstLine(found.stderr) || "no JSON"}). Look them up with: gh api repos/${name} --jq '{owner: .owner.id, repo: .id}'`,
        );
        problems++;
      } else if (github.ids !== undefined) {
        if (github.ids.owner === ids.owner && github.ids.repo === ids.repo) {
          ui.success(
            `Already done: ${ENVIRONMENTS_FILE} has ${name}'s IDs (owner ${ids.owner}, repository ${ids.repo}).`,
          );
        } else {
          ui.error(
            `${ENVIRONMENTS_FILE} has other IDs for ${name} (owner ${github.ids.owner}, repository ${github.ids.repo}) than GitHub (owner ${ids.owner}, repository ${ids.repo}). Correct devops.github.ids by hand, in a pull request.`,
          );
          problems++;
        }
      } else {
        const outcome = await writeIds(ids);
        if (outcome === "skipped") skipped.push("2");
        if (outcome === "failed") problems++;
        // In a dry run too, so it says what the real run would do in step 3, with its exit code.
        if (outcome !== "pushed") idsPending = true;
        if (outcome === "skipped") idsDeclined = true;
      }
    }
  }

  /**
   * Whether this folder's main is exactly GitHub's main, so the push in step 2 sends the IDs
   * commit and nothing else. When not, says which commits differ and what to do.
   */
  async function mainIsGitHubs(): Promise<boolean> {
    const local = head.stdout.trim();
    const ref = await capture("gh", [
      "api",
      `repos/${name}/git/ref/heads/main`,
      "--jq",
      ".object.sha",
    ]);
    const remoteHead = ref.stdout.trim();
    if (ref.status !== 0 || remoteHead === "") {
      ui.error(
        `gh couldn't read main on GitHub (gh api repos/${name}/git/ref/heads/main: ${firstLine(ref.stderr) || "no SHA"}), so the IDs weren't written: the push could send more than the IDs commit. Run pnpm github:setup again later.`,
      );
      return false;
    }
    if (remoteHead === local) return true;
    const extra = await capture("git", ["log", "--oneline", `${remoteHead}..main`]);
    const lines = extra.stdout.split("\n").filter((line) => line.trim() !== "");
    if (extra.status === 0 && lines.length > 0) {
      ui.error(
        `This folder's main has ${lines.length === 1 ? "a commit" : `${lines.length} commits`} that GitHub's main doesn't, so the IDs weren't written: pushing them would send ${lines.length === 1 ? "it" : "them"} too. Push ${lines.length === 1 ? "it" : "them"} yourself if ${lines.length === 1 ? "it belongs" : "they belong"} on main (git push origin main), or move ${lines.length === 1 ? "it" : "them"} to a branch (git branch <name>, then git reset --keep ${remoteHead.slice(0, 12)}), then run pnpm github:setup again.`,
      );
      ui.block(lines, `git log --oneline ${remoteHead.slice(0, 12)}..main`);
    } else {
      ui.error(
        `GitHub's main (${remoteHead.slice(0, 12)}) has commits this folder's main doesn't, so the IDs weren't written. Bring them in (git pull --ff-only origin main), then run pnpm github:setup again.`,
      );
    }
    return false;
  }

  /** Writes the IDs, formats, commits and pushes (only commits on main, before protection). */
  async function writeIds(ids: GitHubIds): Promise<"pushed" | "written" | "skipped" | "failed"> {
    const file = path.join(deps.root, ENVIRONMENTS_FILE);
    const byHand = `In ${ENVIRONMENTS_FILE}, write devops.github as ${idsEntry(github, ids)}, then commit it.`;
    const original = readFileSync(file);
    const edit = addGitHubIds(original.toString("utf8"), github, ids);
    if (edit.status === "not-found") {
      ui.error(
        `${name}'s tokens use the immutable subject, but ${ENVIRONMENTS_FILE} has no single github: { owner, repo } entry for it to add the IDs to. ${byHand}`,
      );
      return "failed";
    }
    const dirty = await capture("git", ["status", "--porcelain", "--", ENVIRONMENTS_FILE]);
    if (dirty.stdout.trim() !== "") {
      ui.error(
        `${ENVIRONMENTS_FILE} has changes that aren't committed, so the IDs weren't written. Commit or undo them, then run pnpm github:setup again. Or: ${byHand}`,
      );
      return "failed";
    }
    const protectedMain = (await mainRuleset()).list !== undefined;
    const push = !protectedMain && branch === "main" && originReady;
    // `git push origin main` sends every commit of main that GitHub doesn't have: only push when
    // that is the IDs commit alone, so local main must be GitHub's main now.
    if (push && !(await mainIsGitHubs())) return "failed";
    const what = `${name}'s tokens use the immutable subject: owner ${ids.owner}, repository ${ids.repo}.`;
    const plan = push
      ? `write them as devops.github.ids in ${ENVIRONMENTS_FILE}, format it, commit it ("${IDS_COMMIT_MESSAGE}") and push main`
      : `write them as devops.github.ids in ${ENVIRONMENTS_FILE} and format it, without committing (${protectedMain ? "main is already protected: commit it in a pull request" : branch !== "main" ? `this folder is on ${branch || "no branch"}, not main` : "origin doesn't point to the repository yet"})`;
    if (options.dryRun) {
      ui.info(`${what} Would ${plan}.`);
      return push ? "pushed" : "written";
    }
    if (!(await agree(`${what} ${plan[0]?.toUpperCase()}${plan.slice(1)}?`))) return "skipped";
    writeFileSync(file, edit.text);
    const format = await capture("pnpm", [
      "exec",
      "biome",
      "check",
      "--write",
      "--linter-enabled=false",
      ENVIRONMENTS_FILE,
    ]);
    if (format.status !== 0) {
      ui.warn(`Biome couldn't format ${ENVIRONMENTS_FILE}; run pnpm format before committing.`);
    }
    // Check the result the way the pipelines will read it: the config, loaded again.
    let reloaded: GitHubIds | undefined;
    let reloadError = "";
    try {
      reloaded = await deps.readIds();
    } catch (error) {
      reloadError = firstLine((error as Error).message);
    }
    if (reloaded?.owner !== ids.owner || reloaded?.repo !== ids.repo) {
      writeFileSync(file, original);
      ui.error(
        `After writing the IDs, the config ${reloadError === "" ? `has ${reloaded === undefined ? "no devops.github.ids" : `other IDs (owner ${reloaded.owner}, repository ${reloaded.repo})`}` : `doesn't load (${reloadError})`}, so ${ENVIRONMENTS_FILE} was put back as it was and nothing was committed. ${byHand}`,
      );
      return "failed";
    }
    ui.success(`Wrote devops.github.ids in ${ENVIRONMENTS_FILE}.`);
    if (!push) {
      ui.info(
        protectedMain
          ? "main is protected, so commit it on a branch and merge it through a pull request."
          : "Commit it on main and push it, then run pnpm github:setup again to protect main.",
      );
      return "written";
    }
    if (!(await change("git", ["add", "--", ENVIRONMENTS_FILE]))) return "failed";
    if (!(await change("git", ["commit", "-m", IDS_COMMIT_MESSAGE, "--", ENVIRONMENTS_FILE]))) {
      ui.info("Fix what the commit reports (the git hook, git's name and email), then commit it.");
      return "failed";
    }
    if (!(await change("git", ["push", "origin", "main"]))) return "failed";
    ui.success("Committed and pushed: the pipelines' role will trust the repository's IDs.");
    return "pushed";
  }

  // 3. The ruleset.
  ui.step("3. Protect main");
  ui.info(
    `A ruleset named main lets changes reach main only through pull requests a code owner approves, with no force push and no deletion. ${MAIN_RULESET_WHY}`,
  );
  const create = ["api", "--method", "POST", `repos/${name}/rulesets`, "--input", "-"];
  const body = MAIN_RULESET_JSON.split("\n");
  const planHelp = () =>
    ui.error(
      `GitHub refused the ruleset: protecting a private repository's branches needs a paid plan (GitHub Pro, Team or Enterprise) for ${github.owner}. Either upgrade the plan, or make the repository public (Settings > General > Danger Zone) if its code may be public, then run pnpm github:setup again. Until then CODEOWNERS is only advisory, and any push to main starts the pipelines.`,
    );
  if (!onGitHub) {
    later(commandLine("gh", RULESETS_LIST(name)), "for a ruleset named main");
    if (options.dryRun) {
      ui.block([commandLine("gh", create)], "Then, without one:");
      ui.block(body, "with this body on its standard input:");
    }
  } else {
    const found = await mainRuleset();
    if (found.error !== undefined) {
      if (isPlanError(found.error)) planHelp();
      else
        ui.error(
          `gh couldn't list ${name}'s rulesets: ${firstLine(found.error)}. ${isPermissionError(found.error) ? `Protecting main needs admin rights on ${name}.` : "Run it again later."}`,
        );
      problems++;
    } else if (found.list !== undefined) {
      const id = found.list.id;
      const current = await capture("gh", ["api", `repos/${name}/rulesets/${id}`]);
      let differences: string[] | undefined;
      try {
        if (current.status === 0) differences = rulesetDifferences(JSON.parse(current.stdout));
      } catch {
        // Reported below.
      }
      if (differences === undefined) {
        ui.error(
          `gh couldn't read the ruleset main (gh api repos/${name}/rulesets/${id}: ${firstLine(current.stderr) || "no JSON"}).`,
        );
        problems++;
      } else if (differences.length === 0) {
        ui.success("Already done: the ruleset main is there, as Launchway sets it.");
        protectedAsExpected = true;
      } else {
        ui.warn("The ruleset main is there, but it differs from Launchway's:");
        rulesetDiffers = true;
        ui.block(differences, "Differences");
        const update = ["api", "--method", "PUT", `repos/${name}/rulesets/${id}`, "--input", "-"];
        if (options.dryRun) {
          ui.info(`Would ask whether to update it: ${commandLine("gh", update)}`);
        } else if (options.yes) {
          ui.warn(
            "Left as it is: --yes never changes a ruleset that is already there, so main isn't protected as Launchway expects. Run pnpm github:setup without --yes to update it, or change it in the repository's settings.",
          );
          problems++;
        } else if (await ui.confirm("Update it to Launchway's ruleset?", false)) {
          const updated = await run("gh", update, { input: MAIN_RULESET_JSON });
          if (updated.status === 0) {
            ui.success("Updated the ruleset main.");
            protectedAsExpected = true;
            rulesetDiffers = false;
          } else {
            if (isPlanError(updated.stderr)) planHelp();
            else ui.error(`GitHub refused the update: ${firstLine(updated.stderr)}`);
            problems++;
          }
        } else {
          skipped.push("3");
        }
      }
    } else if (idsPending) {
      const next = `Commit ${ENVIRONMENTS_FILE} with the IDs on main and push it (git switch main, git add, git commit, git push origin main; or merge it into main), then run pnpm github:setup again.`;
      if (idsDeclined) {
        ui.info(
          `Not yet: step 2 was skipped, and once main is protected the IDs could only reach it through a pull request. main is not protected. When the IDs are needed, run pnpm github:setup again.`,
        );
        skipped.push("3");
      } else {
        ui.warn(
          `${options.dryRun ? "Would wait, leaving main unprotected" : "main is not protected"}: the IDs from step 2 must reach main first, since once main is protected they could only reach it through a pull request. ${next}`,
        );
        problems++;
      }
    } else if (remote.permission !== "ADMIN") {
      ui.error(
        `Protecting main needs admin rights on ${name}; your GitHub account has ${remote.permission || "no"} permission. Ask an admin to run pnpm github:setup.`,
      );
      problems++;
    } else if (options.dryRun) {
      ui.block([commandLine("gh", create)], `${name} has no ruleset named main. Would run:`);
      ui.block(body, "with this body on its standard input:");
    } else if (await agree(`Create the ruleset main on ${name}?`)) {
      ui.info(`$ ${commandLine("gh", create)}`);
      const created = await run("gh", create, { input: MAIN_RULESET_JSON });
      if (created.status === 0) {
        ui.success("main is protected.");
        protectedAsExpected = true;
      } else {
        if (isPlanError(created.stderr)) planHelp();
        else if (isPermissionError(created.stderr))
          ui.error(
            `GitHub refused the ruleset (${firstLine(created.stderr)}): protecting main needs admin rights on ${name}.`,
          );
        else ui.error(`GitHub refused the ruleset: ${firstLine(created.stderr)}`);
        problems++;
      }
    } else {
      skipped.push("3");
    }
  }

  /** What the outro adds when main doesn't end protected as Launchway sets it. */
  function unprotected(): string {
    if (protectedAsExpected) return "";
    return rulesetDiffers
      ? " main's ruleset still differs from Launchway's."
      : " main is not protected yet.";
  }

  if (options.dryRun) {
    ui.outro(
      problems > 0
        ? `Dry run: nothing was changed. The real run would leave ${problems === 1 ? "one step" : `${problems} steps`} to do by hand: see above.${unprotected()}`
        : "Dry run: nothing was changed. Run pnpm github:setup to do the steps.",
    );
  } else if (problems > 0) {
    ui.outro(
      `Finished, with ${problems === 1 ? "one step" : `${problems} steps`} to do by hand: see above.${unprotected()} Run pnpm github:setup again once fixed.`,
    );
  } else if (skipped.length > 0) {
    ui.outro(
      `Finished; skipped step${skipped.length === 1 ? "" : "s"} ${skipped.join(" and ")}.${unprotected()} Run pnpm github:setup again to do ${skipped.length === 1 ? "it" : "them"}.`,
    );
  } else if (!protectedAsExpected) {
    // Not reached today: every path that leaves main unprotected counts a problem or a skip.
    ui.outro("Finished, but main is not protected yet. Run pnpm github:setup again.");
    return 1;
  } else {
    ui.outro(
      `${name} is set up on GitHub. Next: set up the AWS accounts (NEXT-STEPS.md, or docs/launchway/accounts.md).`,
    );
  }
  return problems > 0 ? 1 : 0;
}

/** The URL to add as origin: the protocol gh is set to use (`gh config get git_protocol`). */
async function remoteUrl(
  remote: Remote,
  capture: (command: string, args: readonly string[]) => Promise<RunResult>,
): Promise<string> {
  const protocol = await capture("gh", ["config", "get", "git_protocol"]);
  if (protocol.stdout.trim() === "ssh" && remote.sshUrl !== "") return remote.sshUrl;
  return `${remote.url}.git`;
}
