/**
 * How far a commit has got in every pipeline (design.md section 6, "Release status"), so a person
 * knows in which environments a feature flag can be turned on:
 *
 *   pnpm release:status [<sha>] [--json] [--profile <name>]
 *
 * Read-only, and only against the devops account: it lists pipeline executions and reads their
 * state, nothing else. For every deploy unit it finds the executions started for the commit
 * (their `Source` revision) and which environment stages they have reached. A unit with no
 * execution for the commit may still have it through a later commit that includes it
 * (`git merge-base --is-ancestor`), or not be affected by it at all.
 */
import { homedir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  CodePipelineClient,
  type PipelineExecutionSummary,
  type StageState,
} from "@aws-sdk/client-codepipeline";
import {
  type DevopsAccount,
  deployableEnvironments,
  findRepoRoot,
  loadRepoConfig,
} from "@launchway/config";
import {
  awsConfigPath,
  type CommandRunner,
  type DeployUnit,
  findDeployUnits,
  type Prompter,
  processRunner,
  terminalPrompter,
} from "@launchway/platform-shared";
import { computeAffected } from "./affected.ts";
import {
  commitOf,
  environmentStages,
  isSignInError,
  listExecutions,
  pipelineState,
  type StageStatus,
  stageStatuses,
} from "./codepipeline.ts";
import { isAncestor, resolveCommit, shortSha } from "./git.ts";
import { devopsSession, signInMessage } from "./session.ts";

export interface Cell {
  readonly status: StageStatus | "no-stage";
  /** The stage that explains the status when the environment's own stage isn't reached. */
  readonly stage?: string;
  /** The later commit through which the environment got this one. */
  readonly via?: string;
}

export type RowState =
  /** An execution for this commit, or a later one that includes it. */
  | "tracked"
  /** The commit didn't affect the unit. */
  | "not-affected"
  /** The commit affected the unit, but no execution includes it yet. */
  | "not-started"
  /** The unit's pipeline doesn't exist yet. */
  | "no-pipeline";

export interface Row {
  readonly unit: string;
  readonly state: RowState;
  /** Whether the commit affected the unit; undefined when it couldn't be worked out. */
  readonly affected?: boolean;
  readonly cells: Readonly<Record<string, Cell>>;
  /** The newest execution for this exact commit. */
  readonly execution?: { readonly id: string; readonly status: string };
}

export interface ReleaseStatus {
  readonly sha: string;
  readonly environments: readonly string[];
  readonly rows: readonly Row[];
  /** The furthest environment every relevant pipeline has reached, or null. */
  readonly reached: string | null;
  readonly verdict: string;
}

export interface StatusDeps {
  readonly client: CodePipelineClient;
  readonly runner: CommandRunner;
  readonly repoRoot: string;
  readonly units: readonly string[];
  readonly environments: readonly string[];
  /** The units the commit affected (compared with its first parent); undefined if unknown. */
  readonly affectedUnits: (sha: string) => Promise<ReadonlySet<string> | undefined>;
}

/** How many later executions are inspected per unit, newest first. */
const LATER_LIMIT = 5;

/**
 * The units whose pipelines deploy to the environments. The pipelines app's own pipeline deploys
 * only to devops, so it says nothing about where a flag can be turned on.
 */
export function statusUnits(units: readonly DeployUnit[]): string[] {
  return units.filter((unit) => unit.kind !== "pipelines").map((unit) => unit.name);
}

export async function releaseStatus(deps: StatusDeps, sha: string): Promise<ReleaseStatus> {
  let affected: ReadonlySet<string> | undefined | null = null;
  const affectedBy = async (): Promise<ReadonlySet<string> | undefined> => {
    if (affected === null) affected = await deps.affectedUnits(sha).catch(() => undefined);
    return affected;
  };

  const ancestry = new Map<string, boolean>();
  const includes = async (revision: string): Promise<boolean> => {
    if (!ancestry.has(revision)) {
      // A revision this clone doesn't have can't be checked: it doesn't count.
      const yes = await isAncestor(deps.runner, sha, revision, deps.repoRoot).catch(() => false);
      ancestry.set(revision, yes);
    }
    return ancestry.get(revision) as boolean;
  };

  const rows: Row[] = [];
  for (const unit of deps.units) {
    rows.push(await unitRow(deps, unit, sha, includes, affectedBy));
  }

  const relevant = rows.filter(
    (row) =>
      row.state === "tracked" ||
      row.state === "not-started" ||
      (row.state === "no-pipeline" && row.affected !== false),
  );
  let reached: string | null = null;
  for (const env of deps.environments) {
    if (relevant.length === 0) break;
    if (!relevant.every((row) => row.cells[env]?.status === "succeeded")) break;
    reached = env;
  }
  return {
    sha,
    environments: deps.environments,
    rows,
    reached,
    verdict: verdict(sha, deps.environments, relevant, reached),
  };
}

async function unitRow(
  deps: StatusDeps,
  unit: string,
  sha: string,
  includes: (revision: string) => Promise<boolean>,
  affectedBy: () => Promise<ReadonlySet<string> | undefined>,
): Promise<Row> {
  const empty = Object.fromEntries(
    deps.environments.map((env) => [env, { status: "not-reached" as const }]),
  );
  const executions = await listExecutions(deps.client, unit);
  if (executions === undefined) {
    const affected = (await affectedBy())?.has(unit);
    return {
      unit,
      state: "no-pipeline",
      ...(affected !== undefined ? { affected } : {}),
      cells: empty,
    };
  }

  const exact = executions.filter((e) => commitOf(e) === sha);
  const later: PipelineExecutionSummary[] = [];
  for (const execution of executions) {
    if (later.length >= LATER_LIMIT) break;
    const commit = commitOf(execution);
    if (commit !== undefined && commit !== sha && (await includes(commit))) later.push(execution);
  }

  if (exact.length === 0 && later.length === 0) {
    const affected = (await affectedBy())?.has(unit);
    return {
      unit,
      state: affected === false ? "not-affected" : "not-started",
      ...(affected !== undefined ? { affected } : {}),
      cells: empty,
    };
  }

  const state = await pipelineState(deps.client, unit);
  const stages: StageState[] = state.stageStates ?? [];
  const byEnv = environmentStages(
    stages.map((s) => s.stageName ?? ""),
    deps.environments,
  );
  const statuses = new Map<string, Promise<Map<string, StageStatus>>>();
  const statusOf = (execution: PipelineExecutionSummary) => {
    const id = execution.pipelineExecutionId ?? "";
    if (!statuses.has(id)) statuses.set(id, stageStatuses(deps.client, unit, execution, stages));
    return statuses.get(id) as Promise<Map<string, StageStatus>>;
  };
  const cellOf = async (execution: PipelineExecutionSummary, env: string): Promise<Cell> => {
    const mapping = byEnv.get(env);
    if (mapping?.stage === undefined) return { status: "no-stage" };
    const stageStatus = await statusOf(execution);
    const own = stageStatus.get(mapping.stage) ?? "not-reached";
    if (own !== "not-reached") return { status: own };
    // Not reached: say what it is waiting for (an approval, Build) if anything.
    for (const stage of [...mapping.before].reverse()) {
      const status = stageStatus.get(stage);
      if (status === "awaiting-approval" || status === "queued") return { status, stage };
      if (status === "failed" || status === "in-progress") return { status, stage };
    }
    return { status: own };
  };

  const cells: Record<string, Cell> = {};
  for (const env of deps.environments) {
    let cell: Cell | undefined;
    for (const execution of exact) {
      if ((await cellOf(execution, env)).status === "succeeded") {
        cell = { status: "succeeded" };
        break;
      }
    }
    if (cell === undefined) {
      for (const execution of later) {
        if ((await cellOf(execution, env)).status === "succeeded") {
          cell = { status: "succeeded", via: commitOf(execution) as string };
          break;
        }
      }
    }
    if (cell === undefined) {
      const [newestExact] = exact;
      const [newestLater] = later;
      if (newestExact !== undefined) cell = await cellOf(newestExact, env);
      else if (newestLater !== undefined) {
        cell = { ...(await cellOf(newestLater, env)), via: commitOf(newestLater) as string };
      }
    }
    cells[env] = cell ?? { status: "not-reached" };
  }

  const [newest] = exact;
  return {
    unit,
    state: "tracked",
    affected: true,
    cells,
    ...(newest !== undefined
      ? { execution: { id: newest.pipelineExecutionId ?? "", status: newest.status ?? "" } }
      : {}),
  };
}

const WORDS: Record<Cell["status"], string> = {
  succeeded: "succeeded",
  "in-progress": "in progress",
  "awaiting-approval": "awaiting approval",
  queued: "queued",
  failed: "failed",
  stopped: "stopped",
  superseded: "superseded",
  cancelled: "cancelled",
  skipped: "skipped",
  "not-reached": "not reached",
  "no-stage": "no such stage",
};

export function describeCell(cell: Cell): string {
  let text = WORDS[cell.status];
  if (cell.status === "queued" && cell.stage !== undefined) text += ` behind ${cell.stage}`;
  else if (cell.stage !== undefined && cell.status !== "awaiting-approval") {
    text += ` (${cell.stage})`;
  }
  if (cell.via !== undefined) text += ` via ${shortSha(cell.via)}`;
  return text;
}

function verdict(
  sha: string,
  environments: readonly string[],
  relevant: readonly Row[],
  reached: string | null,
): string {
  const short = shortSha(sha);
  if (relevant.length === 0) {
    return `No pipeline was started for ${short}: it affected no deploy unit, so there is nothing to wait for.`;
  }
  const next = environments[reached === null ? 0 : environments.indexOf(reached) + 1];
  const pending = (env: string): string =>
    relevant
      .filter((row) => row.cells[env]?.status !== "succeeded")
      .map((row) => `${row.unit} (${rowNote(row, env)})`)
      .join(", ");
  if (next === undefined) {
    return `Every pipeline started for ${short} has reached ${reached}: the flag can be turned on in every environment.`;
  }
  if (reached === null) {
    return `Not every pipeline started for ${short} has reached ${next} yet: ${pending(next)}. Keep the flag off everywhere.`;
  }
  return `Every pipeline started for ${short} has reached ${reached}, so the flag can be turned on there. Not yet in ${next}: ${pending(next)}.`;
}

function rowNote(row: Row, env: string): string {
  switch (row.state) {
    case "no-pipeline":
      return "no pipeline yet";
    case "not-started":
      return "no execution includes this commit";
    default:
      return describeCell(row.cells[env] ?? { status: "not-reached" });
  }
}

const STATE_NOTES: Record<RowState, string> = {
  tracked: "",
  "not-affected": "not affected by this commit",
  "not-started": "affected, but no execution includes this commit",
  "no-pipeline": "no pipeline yet: the pipelines app must be deployed",
};

/** The table a person reads, ending with the verdict. */
export function renderStatus(status: ReleaseStatus): string {
  const header = ["unit", ...status.environments, "note"];
  const body = status.rows.map((row) => {
    const tracked = row.state === "tracked";
    const note = tracked
      ? row.execution !== undefined
        ? `execution ${row.execution.id} (${row.execution.status})`
        : "only through a later commit"
      : STATE_NOTES[row.state];
    return [
      row.unit,
      ...status.environments.map((env) =>
        tracked ? describeCell(row.cells[env] ?? { status: "not-reached" }) : "-",
      ),
      note,
    ];
  });
  const widths = header.map((_, i) =>
    Math.max(...[header, ...body].map((cells) => (cells[i] ?? "").length)),
  );
  const line = (cells: string[]) =>
    cells
      .map((cell, i) => (i === cells.length - 1 ? cell : cell.padEnd(widths[i] ?? 0)))
      .join("  ")
      .trimEnd();
  return [
    `Release status of ${status.sha}`,
    "",
    line(header),
    ...body.map(line),
    "",
    status.verdict,
  ].join("\n");
}

export interface StatusOptions {
  /** The commit; defaults to HEAD. */
  readonly ref?: string;
  readonly json?: boolean;
  readonly profile?: string;
}

export interface StatusContext {
  readonly runner: CommandRunner;
  readonly prompter: Prompter;
  readonly repoRoot: string;
  readonly devops: DevopsAccount;
  readonly environments: readonly string[];
  readonly units: readonly string[];
  readonly configPath: string;
  readonly choicesPath: string;
  readonly makeClient: (region: string, profile: string) => CodePipelineClient;
  readonly affectedUnits: StatusDeps["affectedUnits"];
  /** Progress lines (stderr with --json). */
  readonly log: (line: string) => void;
}

/** The whole command: checks, profile, then the status. Returns what to print. */
export async function statusCommand(options: StatusOptions, ctx: StatusContext): Promise<string> {
  const { runner, repoRoot } = ctx;
  const ref = options.ref ?? "HEAD";
  const sha = await resolveCommit(runner, ref, repoRoot);
  if (sha === undefined) {
    throw new Error(
      `${ref} is not a commit in this clone. Fix: run \`git fetch\`, or check the SHA.`,
    );
  }

  const { profile } = await devopsSession(ctx, options.profile);

  let status: ReleaseStatus;
  try {
    status = await releaseStatus(
      {
        client: ctx.makeClient(ctx.devops.region, profile),
        runner,
        repoRoot,
        units: ctx.units,
        environments: ctx.environments,
        affectedUnits: ctx.affectedUnits,
      },
      sha,
    );
  } catch (error) {
    if (isSignInError(error)) throw new Error(signInMessage(profile));
    throw error;
  }
  return options.json === true ? JSON.stringify(status, null, 2) : renderStatus(status);
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      json: { type: "boolean", default: false },
      profile: { type: "string" },
    },
  });
  const json = values.json === true;
  // The repository the command runs in (pnpm runs root scripts from the root), and its config.
  const repoRoot = findRepoRoot(process.cwd());
  const { devops, environments: configuredEnvironments } = await loadRepoConfig(repoRoot);
  const runner = processRunner(repoRoot);
  const output = await statusCommand(
    {
      ...(positionals[0] !== undefined ? { ref: positionals[0] } : {}),
      json,
      ...(values.profile !== undefined ? { profile: values.profile } : {}),
    },
    {
      runner,
      prompter: terminalPrompter(),
      repoRoot,
      devops,
      // Only environments pipelines deploy to: none past the first placeholder account.
      environments: deployableEnvironments(configuredEnvironments).map((e) => e.name),
      units: statusUnits(findDeployUnits(repoRoot)),
      configPath: awsConfigPath(process.env, homedir()),
      choicesPath: path.join(repoRoot, ".launchway", "profiles.local.json"),
      // The profile is set on the client, so credentials in environment variables are not used.
      makeClient: (region, profile) => new CodePipelineClient({ region, profile }),
      affectedUnits: async (commit) => {
        const parent = await resolveCommit(runner, `${commit}^1`, repoRoot);
        const result = await computeAffected(
          { runner, repoRoot, log: () => {} },
          { ...(parent !== undefined ? { base: parent } : {}), head: commit },
        );
        return new Set(result.units);
      },
      log: (line) => (json ? console.error(line) : console.log(line)),
    },
  );
  console.log(output);
  return 0;
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(`release:status: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
