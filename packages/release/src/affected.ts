/**
 * Which deploy units' pipelines must start for the changes between two commits (design.md
 * section 6, "Deciding what to deploy"):
 *
 *   node packages/release/src/affected.ts --base <sha> --head <sha> [--json]
 *
 * 1. Nx's affected projects between the commits (a changed library affects every project that
 *    uses it), intersected with the deploy units.
 * 2. If uv.lock changed: every Python project whose exported dependency set changed, and every
 *    project that depends on it. Nx can't see inside uv.lock (it calls every project that lists
 *    uv.lock as a task input affected), so for Nx only the other changed files count.
 * 3. If `base` is missing, all zeros, unknown to this clone, or not an ancestor of `head` (a force
 *    push), every unit is affected.
 *
 * `pipelinesFirst` is true when the pipelines app (`platform/pipelines`) is affected or a unit was
 * added or removed: the pipelines app must be deployed before the other pipelines start, since a
 * new unit only gets its pipeline then.
 *
 * Nx reads the project graph from the working tree, so check out `head` first. CI does on a push;
 * a manual run of an earlier commit keeps main's latest commit checked out (only main's code runs
 * with the deploy role), so the project graph and the unit list are main's.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { findRepoRoot } from "@launchway/config";
import {
  type CommandRunner,
  type DeployUnit,
  findDeployUnits,
  processRunner,
} from "@launchway/platform-shared";
import { changedFiles, extractCommit, isAncestor, isZeroSha, resolveCommit } from "./git.ts";
import { nxAffected, nxAffectedByFiles, nxGraph, withDependents } from "./nx.ts";
import { changedPythonProjects, pythonProjects } from "./python.ts";

export type AffectedReason =
  /** Nx and uv.lock compared `base` with `head`. */
  | "diff"
  /** No `base` was given, or it was all zeros (the first push to the branch). */
  | "no-base"
  /** This clone doesn't have `base`. */
  | "base-unknown"
  /** `base` is not an ancestor of `head` (history was rewritten). */
  | "not-ancestor";

export interface AffectedResult {
  readonly base: string | null;
  readonly head: string;
  readonly reason: AffectedReason;
  /** The deploy units whose pipelines must start, sorted; the pipelines app included. */
  readonly units: string[];
  /** Start the pipelines app first and wait for it before starting the others. */
  readonly pipelinesFirst: boolean;
  /** The pipelines app's unit name, when the repository has one. */
  readonly pipelinesUnit: string | null;
  /** Units that exist at `head` but not at `base`, and the other way round. */
  readonly addedUnits: string[];
  readonly removedUnits: string[];
  /** Python projects whose dependency set in uv.lock changed. */
  readonly pythonChanged: string[];
}

export interface AffectedDeps {
  readonly runner: CommandRunner;
  readonly repoRoot: string;
  readonly log: (line: string) => void;
  /** Defaults to `findDeployUnits`; tests pass a fake. */
  readonly findUnits?: (root: string) => DeployUnit[];
}

const LOCKFILE = "uv.lock";

export async function computeAffected(
  deps: AffectedDeps,
  options: { readonly base?: string; readonly head: string },
): Promise<AffectedResult> {
  const { runner, repoRoot, log } = deps;
  const findUnits = deps.findUnits ?? findDeployUnits;

  const head = await resolveCommit(runner, options.head, repoRoot);
  if (head === undefined) {
    throw new Error(`${options.head} is not a commit in this clone. Fix: fetch it first.`);
  }
  const checkedOut = await resolveCommit(runner, "HEAD", repoRoot);
  if (checkedOut !== head) {
    log(
      `Note: the checked-out commit is ${checkedOut ?? "unknown"}, not ${head}. Nx reads the project graph from the working tree, so the result may be off. Check out ${head} for an exact answer.`,
    );
  }

  const headUnits = findUnits(repoRoot);
  const pipelinesUnit = headUnits.find((unit) => unit.kind === "pipelines")?.name ?? null;
  const everything = (base: string | null, reason: AffectedReason): AffectedResult => ({
    base,
    head,
    reason,
    units: headUnits.map((unit) => unit.name),
    pipelinesFirst: pipelinesUnit !== null,
    pipelinesUnit,
    addedUnits: [],
    removedUnits: [],
    pythonChanged: [],
  });

  const rawBase = options.base?.trim() ?? "";
  if (rawBase === "" || isZeroSha(rawBase)) return everything(null, "no-base");
  const base = await resolveCommit(runner, rawBase, repoRoot);
  if (base === undefined) return everything(rawBase, "base-unknown");
  if (!(await isAncestor(runner, base, head, repoRoot))) return everything(base, "not-ancestor");

  const temp = mkdtempSync(path.join(tmpdir(), "launchway-affected-"));
  try {
    const baseTree = path.join(temp, "base");
    mkdirSync(baseTree);
    await extractCommit(runner, base, baseTree, path.join(temp, "base.tar"), repoRoot);
    let headTree = repoRoot;
    if (checkedOut !== head) {
      headTree = path.join(temp, "head");
      mkdirSync(headTree);
      await extractCommit(runner, head, headTree, path.join(temp, "head.tar"), repoRoot);
    }

    let baseUnits: DeployUnit[];
    try {
      baseUnits = findUnits(baseTree);
    } catch (error) {
      // An earlier commit with a broken unit: count every unit as new, so the pipelines app goes first.
      log(`Note: could not list the deploy units at ${base}: ${(error as Error).message}`);
      baseUnits = [];
    }
    const baseNames = new Set(baseUnits.map((unit) => unit.name));
    const headNames = new Set(headUnits.map((unit) => unit.name));
    const addedUnits = [...headNames].filter((name) => !baseNames.has(name)).sort();
    const removedUnits = [...baseNames].filter((name) => !headNames.has(name)).sort();
    // A unit's pipeline settings (its compute) are built into its pipeline by the pipelines app,
    // which Nx doesn't see as affected by the unit's package.json.
    const baseSettings = new Map(baseUnits.map((unit) => [unit.name, pipelineSettings(unit)]));
    const settingsChanged = headUnits
      .filter((unit) => baseNames.has(unit.name))
      .filter((unit) => baseSettings.get(unit.name) !== pipelineSettings(unit))
      .map((unit) => unit.name)
      .sort();

    // Every project that lists uv.lock among its task inputs looks affected to Nx when uv.lock
    // changes, Python or not. So the uv export comparison decides what uv.lock affects, and Nx
    // decides for the other files: what Nx finds for them alone, kept only if Nx also finds it for
    // the whole change (Nx can't diff package.json or pnpm-lock.yaml from a file list, so the
    // first answer can be too wide; both are supersets of the right one).
    const files = await changedFiles(runner, base, head, repoRoot);
    const lockChanged = files.includes(LOCKFILE);
    const all = await nxAffected(runner, repoRoot, base, head);
    let affected = new Set(all);
    let pythonChanged: string[] = [];
    if (lockChanged) {
      const others = new Set(
        await nxAffectedByFiles(
          runner,
          repoRoot,
          files.filter((file) => file !== LOCKFILE),
        ),
      );
      affected = new Set(all.filter((name) => others.has(name)));

      const graph = await nxGraph(runner, repoRoot, path.join(temp, "graph.json"));
      pythonChanged = await changedPythonProjects(
        runner,
        pythonProjects(headTree, graph),
        baseTree,
        headTree,
      );
      for (const name of withDependents(graph, pythonChanged)) affected.add(name);
    }

    const pipelinesFirst =
      pipelinesUnit !== null &&
      (affected.has(pipelinesUnit) ||
        addedUnits.length > 0 ||
        removedUnits.length > 0 ||
        settingsChanged.length > 0);
    if (pipelinesFirst && pipelinesUnit !== null) affected.add(pipelinesUnit);

    return {
      base,
      head,
      reason: "diff",
      units: headUnits.map((unit) => unit.name).filter((name) => affected.has(name)),
      pipelinesFirst,
      pipelinesUnit,
      addedUnits,
      removedUnits,
      pythonChanged,
    };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

const REASONS: Record<AffectedReason, string> = {
  diff: "",
  "no-base": "no earlier commit to compare with, so every unit is affected",
  "base-unknown": "this clone doesn't have the earlier commit, so every unit is affected",
  "not-ancestor":
    "the earlier commit is not an ancestor of this one (history was rewritten), so every unit is affected",
};

/** The result for a person. */
export function describeAffected(result: AffectedResult): string[] {
  const range =
    result.base === null
      ? result.head.slice(0, 7)
      : `${result.base.slice(0, 7)}..${result.head.slice(0, 7)}`;
  const lines: string[] = [];
  if (result.reason !== "diff") lines.push(`${range}: ${REASONS[result.reason]}.`);
  if (result.units.length === 0) {
    lines.push(`${range}: no deploy unit is affected; no pipeline starts.`);
    return lines;
  }
  lines.push(`${range}: ${result.units.length} pipeline(s) to start:`);
  for (const unit of result.units) lines.push(`  ${unit}`);
  if (result.pythonChanged.length > 0) {
    lines.push(`Python dependencies changed in uv.lock for: ${result.pythonChanged.join(", ")}.`);
  }
  if (result.addedUnits.length > 0) lines.push(`New units: ${result.addedUnits.join(", ")}.`);
  if (result.removedUnits.length > 0) {
    lines.push(`Removed units: ${result.removedUnits.join(", ")}.`);
  }
  if (result.pipelinesFirst) {
    lines.push(
      `${result.pipelinesUnit} goes first: the other pipelines start once it has succeeded.`,
    );
  }
  return lines;
}

async function main(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      base: { type: "string" },
      head: { type: "string", default: "HEAD" },
      json: { type: "boolean", default: false },
    },
  });
  // The repository the command runs in: pnpm runs root scripts from the root.
  const repoRoot = findRepoRoot(process.cwd());
  const json = values.json === true;
  const result = await computeAffected(
    {
      runner: processRunner(repoRoot),
      repoRoot,
      // With --json, stdout holds only the JSON.
      log: (line) => (json ? console.error(line) : console.log(line)),
    },
    { ...(values.base !== undefined ? { base: values.base } : {}), head: values.head as string },
  );
  if (json) console.log(JSON.stringify(result, null, 2));
  else for (const line of describeAffected(result)) console.log(line);
  return 0;
}

/** What of a unit the pipelines app builds into its pipeline, beyond its name and kind. */
function pipelineSettings(unit: DeployUnit): string {
  return JSON.stringify({ compute: unit.compute ?? null });
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(`affected: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
