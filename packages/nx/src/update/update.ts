/**
 * `launchway update [--to <version>] [--dry-run] [--yes]`: brings a new Launchway version into
 * a repository created with Launchway, as one change to review (design.md section 10).
 *
 * 0. Chooses the version. `--to` names it. Without it, the latest published @launchway/nx
 *    (`pnpm view`, from the registry the repository uses), but only once it is
 *    RELEASE_AGE_DAYS old (`pnpm view @launchway/nx time --json`): until then, the newest
 *    older release that is, if there is one newer than the repository's. The target's publish
 *    date is printed either way.
 * 1. Raises every `@launchway/*` package together: `nx migrate @launchway/nx@<version>` writes
 *    the new version into the catalog of pnpm-workspace.yaml for @launchway/nx and its
 *    `packageGroup`, and lists the migrations between the two versions in migrations.json.
 *    Any `@launchway/*` entry still at another version is then set to it too. A repository
 *    already at the version whose entries disagree gets only that alignment: no nx migrate,
 *    as the migrations follow @launchway/nx's version.
 * 2. `pnpm install` updates pnpm-lock.yaml and node_modules.
 * 3. `nx migrate --run-migrations --agentic=false` runs those migrations, which patch the
 *    files the repository owns (MIGRATIONS.md). `--agentic=false` matters: inside an AI agent
 *    Nx 24 otherwise hands the run to the agent and migrates nothing.
 * 4. `uv lock` when a migration changed pyproject.toml, then `pnpm format`.
 * 5. Removes migrations.json (running it again would run the migrations again) and prints what
 *    changed, the migrations applied and the manual steps they returned.
 *
 * `--dry-run` does all of it in a temporary git worktree of HEAD, prints the diff's summary,
 * and removes the worktree: the repository is not touched. Every command goes through a
 * `Runner`, and the time comes from a clock, so the tests replace both.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MANUAL_STEP_PREFIX } from "../migrations/helpers.ts";
import { readCatalog, setCatalogVersion, WORKSPACE_FILE } from "../shared/catalog.ts";

export const PLUGIN = "@launchway/nx";
export const SCOPE = "@launchway/";
export const MIGRATIONS_FILE = "migrations.json";

/**
 * How old a release must be before `launchway update` takes it without `--to`: the 3 days of
 * `minimumReleaseAge: 4320` in a Launchway repository's pnpm-workspace.yaml. That setting
 * excludes Launchway's own packages (a named version installs right away), so it is not read
 * here: this wait applies whatever the repository sets.
 */
export const RELEASE_AGE_DAYS = 3;
const RELEASE_AGE_MS = RELEASE_AGE_DAYS * 24 * 60 * 60 * 1000;

export const USAGE = `Usage: launchway update [--to <version>] [--dry-run] [--yes]

Brings a new Launchway version into this repository: raises every @launchway/* package in the
catalog of pnpm-workspace.yaml to that version, installs it, and runs the version's migrations,
which update the files the repository owns. Review the result, run \`pnpm check\` and open a
pull request.

Options:
  --to <version>  the version to update to, however recent (default: the latest published
                  @launchway/nx once it is ${RELEASE_AGE_DAYS} days old)
  --dry-run       do it in a temporary git worktree, print what would change, keep nothing
  --yes           do not ask before changing files (needed without a terminal)

Without --to, a release younger than ${RELEASE_AGE_DAYS} days is not taken: the update goes to the
newest release that is at least that old, or waits. Name a version with --to to take it sooner.

The working tree must be clean, so the update's changes can be reviewed on their own.`;

export interface RunOptions {
  readonly cwd: string;
  /** Show the output as it comes (it is captured either way). */
  readonly stream?: boolean;
  readonly env?: Readonly<Record<string, string>>;
}

export interface RunResult {
  /** The exit code; non-zero (or a spawn error) is a failure. */
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type Runner = (
  command: string,
  args: readonly string[],
  options: RunOptions,
) => Promise<RunResult>;

export interface UpdateOptions {
  readonly to?: string;
  readonly dryRun: boolean;
  readonly yes: boolean;
}

export interface UpdateDeps {
  readonly run: Runner;
  /** Asks a yes/no question; undefined when there is nobody to ask (no terminal). */
  readonly confirm: ((question: string) => Promise<boolean>) | undefined;
  /** Progress and results (stdout). */
  readonly log: (text: string) => void;
  /** Why the update stopped (stderr). */
  readonly error: (text: string) => void;
  /** A new empty folder for the dry run's worktree. */
  readonly tempDir?: () => string;
  /** The current time (default: the system clock), to tell how old a release is. */
  readonly now?: () => Date;
}

/** A failure that is explained by its message: printed without a stack trace. */
export class UpdateError extends Error {}

/** A migration listed in migrations.json, as `nx migrate` writes it. */
export interface Migration {
  readonly package: string;
  readonly name: string;
  readonly version: string;
  readonly description?: string;
}

/** What applying an update produced, in the repository or in the dry run's worktree. */
export interface Applied {
  readonly migrations: readonly Migration[];
  readonly manualSteps: readonly string[];
  readonly notes: readonly string[];
}

/** Parses `update`'s arguments. */
export function parseArgs(argv: readonly string[]): UpdateOptions | "help" {
  let to: string | undefined;
  let dryRun = false;
  let yes = false;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] as string;
    if (arg === "--help" || arg === "-h") return "help";
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "--yes" || arg === "-y") yes = true;
    else if (arg === "--to" || arg.startsWith("--to=")) {
      to = arg === "--to" ? argv[++index] : arg.slice("--to=".length);
      if (to === undefined || to === "" || to.startsWith("-")) {
        throw new UpdateError(`--to needs a version, such as --to 1.2.0.\n\n${USAGE}`);
      }
    } else {
      throw new UpdateError(`Unknown option "${arg}".\n\n${USAGE}`);
    }
  }
  return { to, dryRun, yes };
}

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function isVersion(text: string): boolean {
  return SEMVER.test(text);
}

/** Compares two semantic versions, prerelease identifiers included (semver.org, rule 11). */
export function compareVersions(a: string, b: string): number {
  const [pa, pb] = [SEMVER.exec(a), SEMVER.exec(b)];
  if (pa === null || pb === null) throw new Error(`Not a version: ${pa === null ? a : b}`);
  for (const index of [1, 2, 3]) {
    const diff = Number(pa[index]) - Number(pb[index]);
    if (diff !== 0) return Math.sign(diff);
  }
  const [ra, rb] = [pa[4], pb[4]];
  if (ra === undefined || rb === undefined) return ra === rb ? 0 : ra === undefined ? 1 : -1;
  const [ia, ib] = [ra.split("."), rb.split(".")];
  for (let index = 0; index < Math.max(ia.length, ib.length); index++) {
    const [x, y] = [ia[index], ib[index]];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const [nx, ny] = [/^\d+$/.test(x), /^\d+$/.test(y)];
    if (nx && ny && Number(x) !== Number(y)) return Math.sign(Number(x) - Number(y));
    if (nx !== ny) return nx ? -1 : 1;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

const ANSI_COLOURS = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

/** The manual steps in Nx's output: the lines migrations returned with `manualStep()`. */
export function findManualSteps(output: string): string[] {
  const result: string[] = [];
  for (const line of output.replace(ANSI_COLOURS, "").split("\n")) {
    const at = line.indexOf(MANUAL_STEP_PREFIX);
    if (at === -1) continue;
    const step = line.slice(at + MANUAL_STEP_PREFIX.length).trim();
    if (step !== "" && !result.includes(step)) result.push(step);
  }
  return result;
}

/** The migrations in migrations.json, or none when there is no such file. */
export function readMigrations(root: string): Migration[] {
  const file = path.join(root, MIGRATIONS_FILE);
  if (!existsSync(file)) return [];
  const json = JSON.parse(readFileSync(file, "utf8")) as { migrations?: Migration[] };
  return json.migrations ?? [];
}

function readText(file: string): string | undefined {
  return existsSync(file) ? readFileSync(file, "utf8") : undefined;
}

/** The repository's Launchway version: the catalog's @launchway/nx. */
export function currentVersion(root: string): string {
  const yaml = readText(path.join(root, WORKSPACE_FILE)) ?? "";
  const version = readCatalog(yaml).get(PLUGIN);
  if (version === undefined) {
    throw new UpdateError(
      `${WORKSPACE_FILE} has no catalog entry for ${PLUGIN}, so this repository's Launchway version is unknown. A repository created with Launchway lists every @launchway/* package in its catalog, such as "${PLUGIN}": 1.2.0; add the entries with the version you have installed (node_modules/${PLUGIN}/package.json), then run launchway update again.`,
    );
  }
  if (version.startsWith("workspace:")) {
    throw new UpdateError(
      `The catalog links ${PLUGIN} to this workspace (${version}): this repository develops Launchway itself. launchway update is for repositories created with Launchway.`,
    );
  }
  if (!isVersion(version)) {
    throw new UpdateError(
      `The catalog has ${PLUGIN} at "${version}", not an exact version. Launchway's packages are pinned to one version, released together: set every @launchway/* entry in ${WORKSPACE_FILE} to the version installed (node_modules/${PLUGIN}/package.json), then run launchway update again.`,
    );
  }
  return version;
}

/** The catalog's `@launchway/*` entries, with their versions as written. */
export function launchwayEntries(root: string): [name: string, version: string][] {
  const yaml = readText(path.join(root, WORKSPACE_FILE)) ?? "";
  return [...readCatalog(yaml)].filter(([name]) => name.startsWith(SCOPE));
}

const isPrerelease = (version: string) => SEMVER.exec(version)?.[4] !== undefined;

/** When each version of a package was published, from `pnpm view <package> time --json`. */
export function parseReleaseTimes(json: string): Map<string, Date> | undefined {
  const start = json.indexOf("{");
  if (start === -1) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json.slice(start));
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  // `time` alone prints the object itself; with other fields it sits under "time".
  const record =
    "time" in parsed && typeof parsed.time === "object" && parsed.time !== null
      ? parsed.time
      : parsed;
  const times = new Map<string, Date>();
  for (const [version, value] of Object.entries(record)) {
    if (!isVersion(version) || typeof value !== "string") continue;
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) times.set(version, date);
  }
  return times.size > 0 ? times : undefined;
}

/**
 * The release to take without `--to`, when `latest` (newer than `from`, published at `times`)
 * may be too young: `latest` once it is RELEASE_AGE_DAYS old; otherwise the newest release
 * above `from` and below `latest` that is (a prerelease only when `from` is one, as a stable
 * repository should not drift onto one); otherwise undefined.
 */
export function chooseRelease(
  from: string,
  latest: string,
  times: ReadonlyMap<string, Date>,
  now: Date,
): string | undefined {
  const oldEnough = (version: string) => {
    const published = times.get(version);
    return published !== undefined && now.getTime() - published.getTime() >= RELEASE_AGE_MS;
  };
  if (oldEnough(latest)) return latest;
  return [...times.keys()]
    .filter(
      (version) =>
        compareVersions(version, from) > 0 &&
        compareVersions(version, latest) < 0 &&
        (isPrerelease(from) || !isPrerelease(version)) &&
        oldEnough(version),
    )
    .sort(compareVersions)
    .at(-1);
}

/** A publish time as `2026-12-20 14:03 UTC`. */
export function formatDate(date: Date): string {
  return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function describePublished(
  version: string,
  published: Date | undefined,
  now: Date,
  named: boolean,
): string {
  if (published === undefined) {
    return `The registry did not say when Launchway ${version} was published.`;
  }
  const age = now.getTime() - published.getTime();
  const days = Math.floor(age / (24 * 60 * 60 * 1000));
  const ago = days < 1 ? "less than a day ago" : `${days} day${days === 1 ? "" : "s"} ago`;
  const young =
    named && age < RELEASE_AGE_MS
      ? `; it is younger than ${RELEASE_AGE_DAYS} days, and taken because --to names it`
      : "";
  return `Launchway ${version} was published ${formatDate(published)} (${ago})${young}.`;
}

/**
 * pnpm refuses versions younger than `minimumReleaseAge`, and a Launchway release is used the
 * day it comes out: the repository must exclude its packages.
 */
export function checkReleaseAgeExclusion(root: string): void {
  const yaml = readText(path.join(root, WORKSPACE_FILE)) ?? "";
  if (!/^minimumReleaseAge:\s*[1-9]/m.test(yaml)) return;
  const lines = yaml.split("\n");
  const start = lines.findIndex((line) => /^minimumReleaseAgeExclude:/.test(line));
  const block: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (start === -1 || !/^\s+-|^\s*#|^\s*$/.test(line)) break;
    block.push(line);
  }
  const inline = start === -1 ? "" : (lines[start] as string);
  if (!/["']?@launchway\/\*["']?/.test([inline, ...block].join("\n"))) {
    throw new UpdateError(
      `${WORKSPACE_FILE} sets minimumReleaseAge, so pnpm would refuse a Launchway release younger than that. Launchway's packages are released together and used right away: add them to the exclusions, commit, and run launchway update again:\n\nminimumReleaseAgeExclude:\n  - "@launchway/*"\n  - create-launchway`,
    );
  }
}

const indent = (text: string, by = "  ") =>
  text
    .split("\n")
    .map((line) => (line === "" ? line : `${by}${line}`))
    .join("\n");

/** Environment for every Nx command: no daemon left running, no Nx Cloud. */
const NX_ENV = { NX_DAEMON: "false", NX_NO_CLOUD: "true" } as const;

/** Where the update runs, and what a failure there tells the person to do. */
export interface Place {
  /** The repository, or the dry run's worktree. */
  readonly root: string;
  /** How a failure's message names the folder. */
  readonly label: string;
  /** How to get back to where the person started, after a failed step. */
  readonly undo: string;
}

/** The repository itself: a failed update leaves its changes there, uncommitted. */
export function repositoryPlace(root: string): Place {
  return {
    root,
    label: root,
    // pnpm install too: node_modules already has the new versions, and git does not track it.
    undo: `nothing is committed: \`git checkout -- . && git clean -fd && pnpm install\` in ${root} restores it (git clean removes untracked files; pnpm install puts node_modules back to the committed pnpm-lock.yaml), then run launchway update again.`,
  };
}

/** The dry run's worktree: removed by the time a failure is reported. */
export function dryRunPlace(worktree: string): Place {
  return {
    root: worktree,
    label: "the dry run's temporary worktree",
    undo: "this was a dry run, so the repository is untouched: it ran in a temporary worktree of HEAD, which has been removed.",
  };
}

class Steps {
  private index = 0;
  private readonly deps: UpdateDeps;
  private readonly place: Place;

  constructor(deps: UpdateDeps, place: Place) {
    this.deps = deps;
    this.place = place;
  }

  /** Runs a command that must succeed, from the root; returns its output. */
  async must(
    title: string,
    command: string,
    args: readonly string[],
    fix: string,
    env?: Readonly<Record<string, string>>,
  ): Promise<RunResult> {
    this.index++;
    const shown = [command, ...args].join(" ");
    this.deps.log(`\nlaunchway update: ${this.index}. ${title} (${shown})`);
    const result = await this.deps.run(command, args, { cwd: this.place.root, stream: true, env });
    if (result.status !== 0) {
      throw new UpdateError(
        `\`${shown}\` failed (exit code ${result.status}) in ${this.place.label}.${
          result.stderr.trim() === "" ? "" : `\n${indent(result.stderr.trim().slice(-4000))}`
        }\nFix: ${fix}`,
      );
    }
    return result;
  }
}

/**
 * Sets every `@launchway/*` catalog entry that is not at `to` to it; returns those entries
 * with the versions they had.
 */
function alignCatalog(root: string, to: string): [name: string, version: string][] {
  const workspaceFile = path.join(root, WORKSPACE_FILE);
  const yaml = readFileSync(workspaceFile, "utf8");
  const behind = launchwayEntries(root).filter(([, version]) => version !== to);
  if (behind.length === 0) return [];
  let fixed = yaml;
  for (const [name] of behind) fixed = setCatalogVersion(fixed, name, to);
  writeFileSync(workspaceFile, fixed);
  return behind;
}

const describeEntries = (entries: readonly (readonly [string, string])[]) =>
  entries.map(([name, version]) => `${name} (was ${version})`).join(", ");

/**
 * Raises the versions, installs, runs the migrations, locks and formats, in `place.root` (the
 * repository, or the dry run's worktree). When `from` is already `to`, only aligns the
 * `@launchway/*` entries that disagree and installs: the migrations follow @launchway/nx's
 * version, which does not change.
 */
export async function applyUpdate(
  place: Place,
  from: string,
  to: string,
  deps: UpdateDeps,
): Promise<Applied> {
  const root = place.root;
  const steps = new Steps(deps, place);
  const notes: string[] = [];
  const undo = place.undo;
  const pyprojectBefore = readText(path.join(root, "pyproject.toml"));
  const migrate = compareVersions(from, to) !== 0;

  if (migrate) {
    await steps.must(
      `Raising every @launchway/* package to ${to}`,
      "pnpm",
      ["exec", "nx", "migrate", `${PLUGIN}@${to}`],
      `check that ${PLUGIN}@${to} is published on the registry this repository uses (.npmrc), then run launchway update again; ${undo}`,
      NX_ENV,
    );
  }
  // Lockstep: every @launchway/* package at the same version, even one that @launchway/nx's
  // packageGroup missed, or one the catalog already had at another version.
  const aligned = alignCatalog(root, to);
  if (aligned.length > 0) {
    notes.push(
      migrate
        ? `nx migrate did not raise ${describeEntries(aligned)}; launchway update set ${aligned.length === 1 ? "it" : "them"} to ${to} too, as Launchway's packages are released together.`
        : `Aligned ${describeEntries(aligned)} to ${to}: Launchway's packages are released together, and the catalog had them at different versions.`,
    );
  }

  await steps.must(
    "Installing it and updating pnpm-lock.yaml",
    "pnpm",
    // The catalog just changed, so the lockfile must change too: pnpm installs frozen when CI is
    // set, which would refuse exactly what this step is for.
    ["install", "--no-frozen-lockfile"],
    `read pnpm's message above; ${undo}`,
  );

  const migrations = migrate ? readMigrations(root) : [];
  let manualSteps: string[] = [];
  if (migrations.length > 0) {
    const result = await steps.must(
      `Running ${migrations.length} migration${migrations.length === 1 ? "" : "s"}`,
      "pnpm",
      ["exec", "nx", "migrate", "--run-migrations", "--agentic=false"],
      `a migration failed: read its message above, and report it to Launchway with the output; ${undo}`,
      NX_ENV,
    );
    manualSteps = findManualSteps(`${result.stdout}\n${result.stderr}`);
  }

  if (readText(path.join(root, "pyproject.toml")) !== pyprojectBefore) {
    await steps.must(
      "Updating uv.lock (pyproject.toml changed)",
      "uv",
      ["lock"],
      `read uv's message above; ${undo}`,
    );
  }

  // Aligning changes only version numbers in pnpm-workspace.yaml and the lockfile: nothing to
  // format.
  if (migrate) {
    const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    };
    if (manifest.scripts?.format !== undefined) {
      await steps.must(
        "Formatting",
        "pnpm",
        ["format"],
        `read the formatter's message above; ${undo}`,
      );
    } else {
      notes.push("package.json has no format script, so the changed files were not formatted.");
    }
  }

  rmSync(path.join(root, MIGRATIONS_FILE), { force: true });
  return { migrations, manualSteps, notes };
}

function describeMigrations(migrations: readonly Migration[]): string {
  if (migrations.length === 0) return "  (none: this version changes no files of the repository)";
  return migrations
    .map((m) => `  - ${m.name} (${m.version})${m.description ? `: ${m.description}` : ""}`)
    .join("\n");
}

function describeSteps(steps: readonly string[]): string {
  return steps.map((step) => `  - ${step}`).join("\n");
}

async function gitStatus(deps: UpdateDeps, root: string): Promise<string> {
  const result = await deps.run("git", ["status", "--porcelain"], { cwd: root });
  if (result.status !== 0) {
    throw new UpdateError(
      `\`git status\` failed in ${root}: ${result.stderr.trim()}\nlaunchway update needs the repository to be a git repository, so its changes can be reviewed.`,
    );
  }
  return result.stdout.replace(/\n+$/, "");
}

/** Runs `launchway update`; returns the exit code. */
export async function update(
  root: string,
  options: UpdateOptions,
  deps: UpdateDeps,
): Promise<number> {
  const log = deps.log;
  const now = deps.now ?? (() => new Date());
  try {
    const status = await gitStatus(deps, root);
    if (status !== "" && !options.dryRun) {
      throw new UpdateError(
        `The working tree has uncommitted changes:\n${indent(status)}\nlaunchway update changes files, and its changes should be reviewed on their own: commit these changes (or set them aside with \`git stash push -u\`), then run launchway update again.`,
      );
    }
    const from = currentVersion(root);
    let times: ReadonlyMap<string, Date> | undefined;
    let to: string;
    if (options.to !== undefined) {
      to = options.to;
    } else {
      to = await latestVersion(root, deps);
      if (isVersion(to) && compareVersions(to, from) > 0) {
        const latest = to;
        const known = await releaseTimes(root, deps);
        times = known;
        const published = known?.get(latest);
        if (known === undefined || published === undefined) {
          throw new UpdateError(
            `Could not read when ${PLUGIN} ${latest} was published (\`pnpm view ${PLUGIN} time --json\`). Launchway waits ${RELEASE_AGE_DAYS} days before taking a release unless you name it: check the registry in .npmrc and your network, or run launchway update --to ${latest}`,
          );
        }
        const chosen = chooseRelease(from, latest, known, now());
        if (chosen !== latest) {
          const waiting = `the newest release, ${latest}, was published ${formatDate(published)}; Launchway waits ${RELEASE_AGE_DAYS} days before taking a release unless you name it: launchway update --to ${latest}`;
          if (chosen !== undefined) {
            log(`launchway update: ${waiting}\nUpdating to ${chosen} instead.`);
            to = chosen;
          } else if (launchwayEntries(root).every(([, version]) => version === from)) {
            log(`launchway update: ${waiting}\nThis repository stays at Launchway ${from}.`);
            return 0;
          } else {
            log(
              `launchway update: ${waiting}\nThe catalog's @launchway/* entries are at different versions: aligning them to ${from}.`,
            );
            to = from;
          }
        }
      }
    }
    if (!isVersion(to)) {
      throw new UpdateError(`"${to}" is not a version, such as 1.2.0 or 1.3.0-beta.1.`);
    }
    if (compareVersions(to, from) < 0) {
      throw new UpdateError(
        `This repository has Launchway ${from}, newer than ${to}. Updates only go forward: to go back, revert the pull request of the update.`,
      );
    }
    const target = to;
    const entries = launchwayEntries(root);
    const ahead = entries.filter(
      ([, version]) => isVersion(version) && compareVersions(version, target) > 0,
    );
    if (ahead.length > 0) {
      const highest = ahead
        .map(([, version]) => version)
        .sort(compareVersions)
        .at(-1);
      throw new UpdateError(
        `The catalog has ${ahead.map(([name, version]) => `${name} at ${version}`).join(", ")}, newer than ${to}. Launchway's packages move together and only forward: run launchway update --to ${highest}.`,
      );
    }
    const outOfStep = entries.filter(([, version]) => version !== target);
    const aligning = compareVersions(to, from) === 0;
    if (aligning && outOfStep.length === 0) {
      log(`launchway update: this repository is already up to date: Launchway ${from}.`);
      return 0;
    }
    checkReleaseAgeExclusion(root);

    times ??= await releaseTimes(root, deps);
    const published = describePublished(to, times?.get(to), now(), options.to !== undefined);
    if (options.to !== undefined) log(`launchway update: ${published}`);

    if (options.dryRun) {
      return await dryRun(root, from, to, published, status !== "", deps);
    }

    if (!options.yes) {
      if (deps.confirm === undefined) {
        throw new UpdateError(
          "There is no terminal to confirm the update in: run it again with --yes (or try --dry-run first).",
        );
      }
      const yes = await deps.confirm(
        aligning
          ? `Align every @launchway/* package to ${to} in ${root}? The catalog has ${describeEntries(outOfStep)}; this sets them to ${to} and installs them; the changes stay uncommitted for you to review. [y/N] `
          : `Update Launchway from ${from} to ${to} in ${root}? This raises every @launchway/* package, installs them and runs the migrations; the changes stay uncommitted for you to review. [y/N] `,
      );
      if (!yes) {
        log("launchway update: nothing changed.");
        return 1;
      }
    }

    const applied = await applyUpdate(repositoryPlace(root), from, to, deps);
    const changed = await gitStatus(deps, root);
    log(
      [
        "",
        aligning
          ? `launchway update: every @launchway/* package aligned to Launchway ${to}.`
          : `launchway update: Launchway ${from} → ${to}.`,
        published,
        "",
        "Migrations applied:",
        describeMigrations(applied.migrations),
        "",
        "Changed files (git status --short):",
        changed === "" ? "  (none)" : indent(changed),
        ...(applied.notes.length > 0 ? ["", "Notes:", describeSteps(applied.notes)] : []),
        ...(applied.manualSteps.length > 0
          ? ["", "Manual steps the migrations could not do:", describeSteps(applied.manualSteps)]
          : []),
        "",
        "Next: run `pnpm check`, review the changes, and open a pull request.",
      ].join("\n"),
    );
    return 0;
  } catch (error) {
    if (!(error instanceof UpdateError)) throw error;
    deps.error(`launchway update: ${error.message}`);
    return 1;
  }
}

/** The latest published @launchway/nx, from the registry the repository uses (.npmrc). */
async function latestVersion(root: string, deps: UpdateDeps): Promise<string> {
  const result = await deps.run("pnpm", ["view", PLUGIN, "version"], { cwd: root });
  const version = result.stdout.trim().split("\n").at(-1)?.trim() ?? "";
  if (result.status !== 0 || version === "") {
    throw new UpdateError(
      `Could not find the latest ${PLUGIN} (\`pnpm view ${PLUGIN} version\` ${
        result.status !== 0 ? `failed: ${result.stderr.trim()}` : "printed nothing"
      }). Check the registry in .npmrc and your network, or give the version with --to <version>.`,
    );
  }
  return version;
}

/**
 * When each @launchway/nx version was published, from the same registry (.npmrc); undefined
 * when the registry does not say.
 */
async function releaseTimes(
  root: string,
  deps: UpdateDeps,
): Promise<ReadonlyMap<string, Date> | undefined> {
  const result = await deps.run("pnpm", ["view", PLUGIN, "time", "--json"], { cwd: root });
  return result.status === 0 ? parseReleaseTimes(result.stdout) : undefined;
}

/** The update in a temporary worktree of HEAD: prints what would change, keeps nothing. */
async function dryRun(
  root: string,
  from: string,
  to: string,
  published: string,
  dirty: boolean,
  deps: UpdateDeps,
): Promise<number> {
  const log = deps.log;
  const change =
    compareVersions(from, to) === 0
      ? `aligning every @launchway/* package to Launchway ${to}`
      : `Launchway ${from} → ${to}`;
  const parent = (deps.tempDir ?? (() => mkdtempSync(path.join(tmpdir(), "launchway-update-"))))();
  const worktree = path.join(parent, "repository");
  log(
    `launchway update --dry-run: ${change}, in a temporary worktree of HEAD (${worktree}).${
      dirty ? " Uncommitted changes are not included." : ""
    }`,
  );
  let added = false;
  try {
    const add = await deps.run("git", ["worktree", "add", "--detach", worktree, "HEAD"], {
      cwd: root,
    });
    if (add.status !== 0) {
      throw new UpdateError(`Could not create a temporary worktree: ${add.stderr.trim()}`);
    }
    added = true;
    const install = await deps.run("pnpm", ["install", "--frozen-lockfile"], {
      cwd: worktree,
      stream: true,
    });
    if (install.status !== 0) {
      throw new UpdateError(
        `\`pnpm install --frozen-lockfile\` failed in the temporary worktree: ${install.stderr.trim()}\nFix: run \`pnpm install\` in the repository, commit pnpm-lock.yaml, and try again.`,
      );
    }
    const applied = await applyUpdate(dryRunPlace(worktree), from, to, deps);
    await deps.run("git", ["add", "--all"], { cwd: worktree });
    const stat = await deps.run("git", ["diff", "--cached", "--stat"], { cwd: worktree });
    log(
      [
        "",
        `launchway update --dry-run: ${change} would change:`,
        stat.stdout.trim() === "" ? "  (no files)" : indent(stat.stdout.replace(/\n+$/, "")),
        published,
        "",
        "Migrations that would run:",
        describeMigrations(applied.migrations),
        ...(applied.notes.length > 0 ? ["", "Notes:", describeSteps(applied.notes)] : []),
        ...(applied.manualSteps.length > 0
          ? ["", "Manual steps it would leave:", describeSteps(applied.manualSteps)]
          : []),
        "",
        `Nothing was changed in ${root}. Run launchway update without --dry-run to apply it.`,
      ].join("\n"),
    );
    return 0;
  } finally {
    if (added) {
      const removed = await deps.run("git", ["worktree", "remove", "--force", worktree], {
        cwd: root,
      });
      if (removed.status !== 0) {
        log(
          `launchway update: could not remove the temporary worktree ${worktree}: ${removed.stderr.trim()}. Remove it with \`git worktree remove --force ${worktree}\`.`,
        );
      }
    }
    rmSync(parent, { recursive: true, force: true });
    await deps.run("git", ["worktree", "prune"], { cwd: root });
  }
}
