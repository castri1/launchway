/**
 * What each pipeline step runs on, how long it takes and what it costs (platform/pipelines/README.md,
 * "Compute"), with a suggestion only where the numbers justify one:
 *
 *   pnpm release:compute [--days 30] [--json] [--profile <name>]
 *
 * Read-only, and only against the devops account: it reads CodeBuild projects and their builds,
 * nothing else (codebuild.ts). Every price is in pricing.ts; these are estimates from the build
 * records, not the bill.
 *
 * For every deploy unit (`findDeployUnits`) and each of its steps (`pipelineSteps`) it shows:
 * the compute the repository chooses and where (the unit's package.json or the default in
 * platform/config), the compute CodeBuild actually runs (they differ until the pipelines app's own
 * pipeline next runs), the builds in the window (succeeded, failed), the median and longest
 * duration and the median of the BUILD phase of the successful ones, and the estimated cost a run
 * and in the window.
 *
 * The suggestion rules (`suggest`), each with its thresholds below:
 *
 * 1. A deploy step on `arm-small` whose median is under SHORT_DEPLOY_SECONDS: `microvm-512mb`
 *    bills by the second instead of by the started minute.
 * 2. A step on MicroVM with a failed build in the window: its log may show the size is too small;
 *    the next size (or `arm-small`) is the change to try.
 * 3. A Build on `arm-small` whose median is over LONG_BUILD_SECONDS: ARM medium might halve it (not
 *    a pipeline compute yet, so only for information).
 * 4. A step on MicroVM whose median is SLOWER_FACTOR times (and SLOWER_MIN_SECONDS more than) its
 *    median on `arm-small` in the same window.
 *
 * Rules 1, 3 and 4 need at least MIN_RUNS successful builds on the compute they compare.
 */
import { homedir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  type DevopsAccount,
  deployableEnvironments,
  type Environment,
  findRepoRoot,
  loadRepoConfig,
  needsApproval,
  type PipelineCompute,
  type PipelineComputeChoice,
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
import { type BuildInfo, buildsSince, type CodeBuildReader, cliCodeBuild } from "./codebuild.ts";
import {
  ARM_MEDIUM_PER_MINUTE,
  ARM_SMALL_PER_MINUTE,
  buildCost,
  type ComputeLabel,
  computeOf,
  EC2_FREE_MINUTES_PER_MONTH,
  ec2BilledMinutes,
  isEc2,
  isMicroVm,
  MICROVM_MINIMUM_SECONDS,
  MICROVM_PER_GB_SECOND,
  MICROVM_PER_VCPU_SECOND,
  MICROVM_SIZES,
  median,
  microVmBilledSeconds,
  nextCompute,
  PRICES_AS_OF,
  PRICES_REGION,
  PRICES_SOURCE,
} from "./pricing.ts";
import { devopsSession } from "./session.ts";

/** The window when `--days` is not given. */
export const DEFAULT_DAYS = 30;
/** The longest window: CodeBuild keeps build records for a year. */
export const MAX_DAYS = 365;

/** Rule 1: a deploy step on arm-small with a median under this many seconds. */
export const SHORT_DEPLOY_SECONDS = 120;
/** Rule 3: a Build on arm-small with a median over this many seconds. */
export const LONG_BUILD_SECONDS = 600;
/** Rule 4: a MicroVM median this many times the arm-small median … */
export const SLOWER_FACTOR = 1.5;
/** … and at least this many seconds longer. */
export const SLOWER_MIN_SECONDS = 30;
/** Rules 1, 3 and 4: the fewest successful builds on a compute to judge it by. */
export const MIN_RUNS = 3;
/** The size rule 1 suggests for a short deploy step. */
export const SHORT_DEPLOY_COMPUTE = "microvm-512mb";

export type StepKind = "build" | "deploy";

/** One CodeBuild project of a unit's pipeline. */
export interface PipelineStep {
  readonly unit: DeployUnit;
  /** `build`, `deploy-<env>` or `prepare-<env>`: the project name's suffix. */
  readonly step: string;
  /** Which compute setting it follows: `build`, or `deploy` for Deploy and Prepare. */
  readonly kind: StepKind;
  readonly project: string;
}

/** The CodeBuild project name of a unit's step, as packages/pipelines/src/pipeline.ts names it. */
export function projectName(unit: string, step: string): string {
  return `pipeline-${unit.replace(/[^A-Za-z0-9_-]/g, "-")}-${step}`.slice(0, 255);
}

/**
 * Every unit's steps, as packages/pipelines/src/app.ts builds them: Build, then for every
 * environment pipelines deploy to (`deployableEnvironments`) a Deploy, preceded by a Prepare when
 * the environment needs approval. The pipelines app's own pipeline deploys only to `devops`.
 */
export function pipelineSteps(
  units: readonly DeployUnit[],
  environments: readonly Environment[],
): PipelineStep[] {
  const steps: PipelineStep[] = [];
  for (const unit of units) {
    const add = (step: string, kind: StepKind) =>
      steps.push({ unit, step, kind, project: projectName(unit.name, step) });
    add("build", "build");
    if (unit.kind === "pipelines") {
      add("deploy-devops", "deploy");
      continue;
    }
    for (const env of deployableEnvironments(environments)) {
      if (needsApproval(env, environments)) add(`prepare-${env.name}`, "deploy");
      add(`deploy-${env.name}`, "deploy");
    }
  }
  return steps;
}

/** Where a step's compute is chosen, as the line to change. */
export function settingOf(
  unit: DeployUnit,
  kind: StepKind,
): {
  readonly compute: PipelineCompute | undefined;
  readonly where: "unit" | "default";
  readonly line: string;
} {
  const own = unit.compute?.[kind];
  return own !== undefined
    ? { compute: own, where: "unit", line: unitLine(unit, kind) }
    : {
        compute: undefined,
        where: "default",
        line: `pipelines.compute.${kind} in platform/config/environments.ts`,
      };
}

/** The line a unit sets its own compute with. */
export function unitLine(unit: DeployUnit, kind: StepKind): string {
  return `launchway.compute.${kind} in ${unit.root}/package.json`;
}

export interface ComputeGroup {
  readonly compute: ComputeLabel;
  /** Finished builds on this compute. */
  readonly runs: number;
  readonly succeeded: number;
  readonly failed: number;
  /** Of the successful builds. */
  readonly medianSeconds?: number;
  /** Estimated, every finished build at its own duration. */
  readonly cost?: number;
}

export interface StepReport {
  readonly unit: string;
  readonly root: string;
  readonly step: string;
  readonly kind: StepKind;
  readonly project: string;
  readonly configured: PipelineCompute;
  readonly configuredIn: "unit" | "default";
  /** The line that sets `configured`. */
  readonly setting: string;
  /** What CodeBuild runs now; null when the project doesn't exist. */
  readonly actual: ComputeLabel | null;
  readonly mismatch: boolean;
  /** Builds started in the window. */
  readonly runs: number;
  readonly succeeded: number;
  /** FAILED, FAULT or TIMED_OUT. */
  readonly failed: number;
  readonly stopped: number;
  readonly inProgress: number;
  /** Duration (start to end) of the successful builds. */
  readonly medianSeconds?: number;
  readonly maxSeconds?: number;
  readonly medianBuildPhaseSeconds?: number;
  /** The median run on the compute CodeBuild runs now (the repository's, without a project). */
  readonly costPerRun?: number;
  /** Every finished build in the window, each at its own compute and duration. */
  readonly windowCost: number;
  /** Minutes EC2 billed in the window (counted against the free minutes). */
  readonly ec2Minutes: number;
  /** The builds in the window by the compute they ran on, newest compute first. */
  readonly byCompute: readonly ComputeGroup[];
  readonly latestFailure?: {
    readonly id: string;
    readonly compute: ComputeLabel;
    readonly logLink?: string;
  };
}

export type Rule =
  "deploy-to-microvm" | "microvm-failed" | "build-to-arm-medium" | "microvm-slower";

export interface Suggestion {
  readonly rule: Rule;
  readonly unit: string;
  readonly step: string;
  readonly message: string;
  /** The exact change, or what would be changed once possible. */
  readonly change: string;
}

export interface ComputeReport {
  readonly days: number;
  readonly since: string;
  readonly until: string;
  readonly region: string;
  readonly prices: {
    readonly asOf: string;
    readonly source: string;
    readonly region: string;
    readonly armSmallPerMinute: number;
    readonly armMediumPerMinute: number;
    readonly microVmPerVcpuSecond: number;
    readonly microVmPerGbSecond: number;
    readonly microVmMinimumSeconds: number;
    readonly ec2FreeMinutesPerMonth: number;
  };
  readonly steps: readonly StepReport[];
  readonly totals: {
    readonly cost: number;
    readonly ec2Minutes: number;
    /** EC2 minutes of builds started this calendar month (UTC). */
    readonly ec2MinutesThisMonth: number;
    /** Whether the window covers the whole month so far. */
    readonly monthComplete: boolean;
    readonly ec2FreeMinutesPerMonth: number;
  };
  readonly suggestions: readonly Suggestion[];
  readonly notes: readonly string[];
}

const FAILED = new Set(["FAILED", "FAULT", "TIMED_OUT"]);

const seconds = (build: BuildInfo): number | undefined =>
  build.start !== undefined && build.end !== undefined
    ? (build.end.getTime() - build.start.getTime()) / 1000
    : undefined;

const finished = (build: BuildInfo): boolean =>
  build.status !== "IN_PROGRESS" && seconds(build) !== undefined;

const computeOfBuild = (build: BuildInfo): ComputeLabel => computeOf(build.type, build.computeType);

/** The statistics of one step from its project and builds. */
export function stepReport(
  step: PipelineStep,
  defaults: PipelineComputeChoice,
  actual: ComputeLabel | null,
  builds: readonly BuildInfo[],
): StepReport {
  const setting = settingOf(step.unit, step.kind);
  const configured = setting.compute ?? defaults[step.kind];
  const done = builds.filter(finished);
  const ok = done.filter((b) => b.status === "SUCCEEDED");
  const durations = ok.map((b) => seconds(b) as number);
  const phases = ok.flatMap((b) =>
    b.buildPhaseSeconds !== undefined ? [b.buildPhaseSeconds] : [],
  );

  const groups = new Map<ComputeLabel, BuildInfo[]>();
  for (const build of done) {
    const compute = computeOfBuild(build);
    groups.set(compute, [...(groups.get(compute) ?? []), build]);
  }
  const byCompute: ComputeGroup[] = [...groups].map(([compute, list]) => {
    const good = list.filter((b) => b.status === "SUCCEEDED").map((b) => seconds(b) as number);
    const costs = list.map((b) => buildCost(compute, seconds(b) as number));
    const groupMedian = median(good);
    return {
      compute,
      runs: list.length,
      succeeded: good.length,
      failed: list.filter((b) => FAILED.has(b.status)).length,
      ...(groupMedian !== undefined ? { medianSeconds: groupMedian } : {}),
      ...(costs.every((c) => c !== undefined)
        ? { cost: costs.reduce((sum, c) => sum + (c as number), 0) }
        : {}),
    };
  });

  const current = actual ?? configured;
  const medianSeconds = median(durations);
  const currentMedian =
    byCompute.find((g) => g.compute === current)?.medianSeconds ?? medianSeconds;
  const costPerRun = currentMedian === undefined ? undefined : buildCost(current, currentMedian);
  const buildPhase = median(phases);
  const failure = builds.find((b) => FAILED.has(b.status));

  return {
    unit: step.unit.name,
    root: step.unit.root,
    step: step.step,
    kind: step.kind,
    project: step.project,
    configured,
    configuredIn: setting.where,
    setting: setting.where === "unit" ? setting.line : `${setting.line} (default)`,
    actual,
    mismatch: actual !== null && actual !== configured,
    runs: builds.length,
    succeeded: ok.length,
    failed: builds.filter((b) => FAILED.has(b.status)).length,
    stopped: builds.filter((b) => b.status === "STOPPED").length,
    inProgress: builds.filter((b) => b.status === "IN_PROGRESS").length,
    ...(medianSeconds !== undefined ? { medianSeconds } : {}),
    ...(durations.length > 0 ? { maxSeconds: Math.max(...durations) } : {}),
    ...(buildPhase !== undefined ? { medianBuildPhaseSeconds: buildPhase } : {}),
    ...(costPerRun !== undefined ? { costPerRun } : {}),
    windowCost: byCompute.reduce((sum, g) => sum + (g.cost ?? 0), 0),
    ec2Minutes: done
      .filter((b) => isEc2(computeOfBuild(b)))
      .reduce((sum, b) => sum + ec2BilledMinutes(seconds(b) as number), 0),
    byCompute,
    ...(failure !== undefined
      ? {
          latestFailure: {
            id: failure.id,
            compute: computeOfBuild(failure),
            ...(failure.logLink !== undefined ? { logLink: failure.logLink } : {}),
          },
        }
      : {}),
  };
}

/** `65` → `1m05s`, `42.4` → `42s`. */
export function formatSeconds(value: number | undefined): string {
  if (value === undefined) return "-";
  const whole = Math.round(value);
  if (whole < 60) return `${whole}s`;
  return `${Math.floor(whole / 60)}m${String(whole % 60).padStart(2, "0")}s`;
}

export function formatDollars(value: number | undefined): string {
  return value === undefined ? "-" : `$${value.toFixed(4)}`;
}

/**
 * The suggestions the numbers justify (rules 1 to 4 above), for the steps a unit's package.json can
 * change. A step whose repository compute differs from CodeBuild's gets none: it changes anyway
 * when the pipelines are updated.
 */
export function suggest(
  steps: readonly StepReport[],
  units: readonly DeployUnit[],
  ec2MinutesThisMonth: number,
): Suggestion[] {
  const suggestions: Suggestion[] = [];
  const freeNote =
    ec2MinutesThisMonth < EC2_FREE_MINUTES_PER_MONTH
      ? ` While the account stays within its ${EC2_FREE_MINUTES_PER_MONTH} free EC2 minutes a month (${ec2MinutesThisMonth} used by the pipelines this month), arm-small costs nothing, so this saves money only past them.`
      : "";

  for (const step of steps) {
    const unit = units.find((u) => u.name === step.unit);
    if (unit === undefined || step.mismatch) continue;
    const current = step.actual ?? step.configured;
    const group = (compute: ComputeLabel) => step.byCompute.find((g) => g.compute === compute);
    const line = unitLine(unit, step.kind);
    const where = `${step.unit} ${step.step}`;

    // 1. A short deploy step on arm-small.
    const arm = group("arm-small");
    if (
      step.kind === "deploy" &&
      current === "arm-small" &&
      arm?.medianSeconds !== undefined &&
      arm.succeeded >= MIN_RUNS &&
      arm.medianSeconds < SHORT_DEPLOY_SECONDS
    ) {
      const now = buildCost("arm-small", arm.medianSeconds) as number;
      const then = buildCost(SHORT_DEPLOY_COMPUTE, arm.medianSeconds) as number;
      const minutes = ec2BilledMinutes(arm.medianSeconds);
      suggestions.push({
        rule: "deploy-to-microvm",
        unit: step.unit,
        step: step.step,
        message: `${where}: its median of ${formatSeconds(arm.medianSeconds)} on arm-small is billed as ${minutes} minute${minutes === 1 ? "" : "s"} (${formatDollars(now)} a run). ${SHORT_DEPLOY_COMPUTE} at the same duration would bill ${microVmBilledSeconds(arm.medianSeconds)} s of its base size, about ${formatDollars(then)} a run (burst not included).${freeNote}`,
        change: `set ${line} to "${SHORT_DEPLOY_COMPUTE}" (it applies to every Deploy and Prepare step of ${step.unit})`,
      });
    }

    // 2. Failures on MicroVM.
    if (isMicroVm(current)) {
      const micro = group(current);
      if (micro !== undefined && micro.failed > 0) {
        const next = nextCompute(current);
        const failure = step.latestFailure;
        const log =
          failure !== undefined && failure.compute === current
            ? ` Latest: ${failure.id}${failure.logLink !== undefined ? ` (${failure.logLink})` : ""}.`
            : "";
        suggestions.push({
          rule: "microvm-failed",
          unit: step.unit,
          step: step.step,
          message: `${where}: ${micro.failed} of ${micro.runs} run${micro.runs === 1 ? "" : "s"} on ${current} failed in the window.${log} Look in the log for signs the size is too small: "Killed", exit code 137 or "JavaScript heap out of memory" (memory), "No space left on device" (disk), "command not found" (a tool the MicroVM image lacks). If it shows one, try ${next}${next === "arm-small" ? "" : " or arm-small"}.`,
          change: `set ${line} to "${next}"${next === "arm-small" ? "" : ' (or "arm-small")'}`,
        });
      }
    }

    // 3. A long Build on arm-small.
    if (
      step.kind === "build" &&
      current === "arm-small" &&
      arm?.medianSeconds !== undefined &&
      arm.succeeded >= MIN_RUNS &&
      arm.medianSeconds > LONG_BUILD_SECONDS
    ) {
      const half = arm.medianSeconds / 2;
      const now = buildCost("arm-small", arm.medianSeconds) as number;
      const then = buildCost("arm-medium", half) as number;
      suggestions.push({
        rule: "build-to-arm-medium",
        unit: step.unit,
        step: step.step,
        message: `${where}: its median is ${formatSeconds(arm.medianSeconds)} on arm-small (${formatDollars(now)} a run). ARM medium ($${ARM_MEDIUM_PER_MINUTE} a minute) might about halve it: ${formatSeconds(half)} for about ${formatDollars(then)} a run. For information only: arm-medium is not a pipeline compute yet (packages/pipelines/src/compute.ts), and adding one needs the platform owners.`,
        change: `none yet; once arm-medium is a pipeline compute: ${line}`,
      });
    }

    // 4. A MicroVM step much slower than on arm-small.
    if (isMicroVm(current)) {
      const micro = group(current);
      if (
        micro?.medianSeconds !== undefined &&
        arm?.medianSeconds !== undefined &&
        micro.succeeded >= MIN_RUNS &&
        arm.succeeded >= MIN_RUNS &&
        micro.medianSeconds >= SLOWER_FACTOR * arm.medianSeconds &&
        micro.medianSeconds - arm.medianSeconds >= SLOWER_MIN_SECONDS
      ) {
        const next = nextCompute(current);
        suggestions.push({
          rule: "microvm-slower",
          unit: step.unit,
          step: step.step,
          message: `${where}: its median on ${current} is ${formatSeconds(micro.medianSeconds)}, against ${formatSeconds(arm.medianSeconds)} on arm-small earlier in the window. Its base of ${MICROVM_SIZES[current].vcpus} vCPU may be too little for it; a step that waits longer also keeps the pipeline (and CodePipeline's action minutes) running longer.`,
          change: `set ${line} to "${next}"${next === "arm-small" ? "" : ' or "arm-small"'}`,
        });
      }
    }
  }
  return suggestions;
}

export interface ComputeDeps {
  readonly reader: CodeBuildReader;
  readonly units: readonly DeployUnit[];
  readonly environments: readonly Environment[];
  readonly defaults: PipelineComputeChoice;
  readonly region: string;
  readonly days: number;
  readonly now: Date;
}

export async function computeReport(deps: ComputeDeps): Promise<ComputeReport> {
  const { reader, units, now, days } = deps;
  const since = new Date(now.getTime() - days * 86_400_000);
  const steps = pipelineSteps(units, deps.environments);
  const { found, missing } = await reader.projects(steps.map((s) => s.project));
  const projects = new Map(found.map((p) => [p.name, computeOf(p.type, p.computeType)]));

  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  let ec2MinutesThisMonth = 0;
  const reports: StepReport[] = [];
  for (const step of steps) {
    const actual = projects.get(step.project) ?? null;
    const builds = actual === null ? [] : await buildsSince(reader, step.project, since);
    for (const build of builds) {
      const duration = seconds(build);
      if (
        build.start !== undefined &&
        build.start >= monthStart &&
        duration !== undefined &&
        build.status !== "IN_PROGRESS" &&
        isEc2(computeOfBuild(build))
      ) {
        ec2MinutesThisMonth += ec2BilledMinutes(duration);
      }
    }
    reports.push(stepReport(step, deps.defaults, actual, builds));
  }

  const notes: string[] = [];
  if (deps.region !== PRICES_REGION) {
    notes.push(
      `The devops account is in ${deps.region}, but the prices are those of ${PRICES_REGION}: costs there may differ.`,
    );
  }
  for (const step of reports.filter((s) => s.mismatch)) {
    notes.push(
      `${step.unit} ${step.step}: the repository chooses ${step.configured} (${step.setting}), but CodeBuild runs ${step.actual}. The pipelines are not updated yet: they are when the platform-pipelines pipeline next runs.`,
    );
  }
  if (missing.length > 0) {
    notes.push(
      `No CodeBuild project yet for: ${missing.join(", ")}. Their pipelines are created when the platform-pipelines pipeline next runs.`,
    );
  }
  const unpriced = new Set(
    reports.flatMap((s) => s.byCompute.filter((g) => g.cost === undefined).map((g) => g.compute)),
  );
  if (unpriced.size > 0) {
    notes.push(`No price for ${[...unpriced].join(", ")}: its builds are not in the costs.`);
  }
  if (reports.some((s) => s.byCompute.some((g) => isMicroVm(g.compute)))) {
    notes.push(
      "MicroVM costs are of the base size only: burst above it (up to 4 times) is billed while a build uses it and is not in the build record.",
    );
  }

  const totalMinutes = reports.reduce((sum, s) => sum + s.ec2Minutes, 0);
  return {
    days,
    since: since.toISOString(),
    until: now.toISOString(),
    region: deps.region,
    prices: {
      asOf: PRICES_AS_OF,
      source: PRICES_SOURCE,
      region: PRICES_REGION,
      armSmallPerMinute: ARM_SMALL_PER_MINUTE,
      armMediumPerMinute: ARM_MEDIUM_PER_MINUTE,
      microVmPerVcpuSecond: MICROVM_PER_VCPU_SECOND,
      microVmPerGbSecond: MICROVM_PER_GB_SECOND,
      microVmMinimumSeconds: MICROVM_MINIMUM_SECONDS,
      ec2FreeMinutesPerMonth: EC2_FREE_MINUTES_PER_MONTH,
    },
    steps: reports,
    totals: {
      cost: reports.reduce((sum, s) => sum + s.windowCost, 0),
      ec2Minutes: totalMinutes,
      ec2MinutesThisMonth,
      monthComplete: since <= monthStart,
      ec2FreeMinutesPerMonth: EC2_FREE_MINUTES_PER_MONTH,
    },
    suggestions: suggest(reports, units, ec2MinutesThisMonth),
    notes,
  };
}

/** For the steps that ran on more than one compute in the window, each compute's numbers. */
function byComputeLines(steps: readonly StepReport[]): string[] {
  const mixed = steps.filter((s) => s.byCompute.length > 1);
  if (mixed.length === 0) return [];
  return [
    "",
    "Steps that ran on more than one compute in the window:",
    ...mixed.map(
      (s) =>
        `- ${s.unit} ${s.step}: ${s.byCompute
          .map(
            (g) =>
              `${g.compute} ${g.runs} run${g.runs === 1 ? "" : "s"} (${g.succeeded} ok, ${g.failed} failed), median ${formatSeconds(g.medianSeconds)}, ${formatDollars(g.cost)}`,
          )
          .join("; ")}`,
    ),
  ];
}

/** The table a person reads, then the totals, suggestions and notes. */
export function renderCompute(report: ComputeReport): string {
  const header = [
    "unit",
    "step",
    "configured",
    "actual",
    "runs",
    "ok",
    "failed",
    "median",
    "max",
    "BUILD phase",
    "$/run",
    "$ window",
  ];
  const body = report.steps.map((s) => [
    s.unit,
    s.step,
    `${s.configured} (${s.configuredIn})`,
    s.actual === null ? "no project" : `${s.actual}${s.mismatch ? " *" : ""}`,
    String(s.runs),
    String(s.succeeded),
    String(s.failed),
    formatSeconds(s.medianSeconds),
    formatSeconds(s.maxSeconds),
    formatSeconds(s.medianBuildPhaseSeconds),
    formatDollars(s.costPerRun),
    formatDollars(s.windowCost),
  ]);
  const widths = header.map((_, i) =>
    Math.max(...[header, ...body].map((cells) => (cells[i] ?? "").length)),
  );
  const line = (cells: string[]) =>
    cells
      .map((cell, i) => cell.padEnd(widths[i] ?? 0))
      .join("  ")
      .trimEnd();

  const t = report.totals;
  const month = `${t.ec2MinutesThisMonth} of ${t.ec2FreeMinutesPerMonth} free this calendar month${t.monthComplete ? "" : " (the window starts after the month did, so possibly more)"}`;
  const out = [
    `Pipeline compute, last ${report.days} days (${report.since.slice(0, 10)} to ${report.until.slice(0, 10)}), ${report.region}`,
    `Durations are of successful builds (start to end); "$/run" is the median run on the compute CodeBuild runs now; "$ window" every finished build at its own compute. Estimates from ${report.prices.region} prices of ${report.prices.asOf}, before free minutes.`,
    "",
    line(header),
    ...body.map(line),
    ...(report.steps.some((s) => s.mismatch)
      ? ["", "* differs from what the repository chooses: see the notes."]
      : []),
    ...byComputeLines(report.steps),
    "",
    `Estimated cost in the window: ${formatDollars(t.cost)}.`,
    `EC2 minutes billed in the window: ${t.ec2Minutes}; ${month}. The free minutes are shared by every project in the account, and this counts only the pipelines.`,
    "",
  ];
  if (report.suggestions.length === 0) {
    out.push("Suggestions: none; the numbers don't justify a change.");
  } else {
    out.push("Suggestions:");
    for (const s of report.suggestions) out.push(`- ${s.message}`, `  Change: ${s.change}.`);
  }
  if (report.notes.length > 0) {
    out.push("", "Notes:", ...report.notes.map((n) => `- ${n}`));
  }
  return out.join("\n");
}

export interface ComputeOptions {
  readonly days?: number;
  readonly json?: boolean;
  readonly profile?: string;
}

export interface ComputeContext {
  readonly runner: CommandRunner;
  readonly prompter: Prompter;
  readonly devops: DevopsAccount;
  readonly environments: readonly Environment[];
  readonly defaults: PipelineComputeChoice;
  readonly units: readonly DeployUnit[];
  readonly configPath: string;
  readonly choicesPath: string;
  readonly makeReader: (region: string, profile: string) => CodeBuildReader;
  readonly now: () => Date;
  /** Progress lines (stderr with --json). */
  readonly log: (line: string) => void;
}

/** `--days` as a whole number of days from 1 to MAX_DAYS. */
export function parseDays(value: string | undefined): number {
  if (value === undefined) return DEFAULT_DAYS;
  const days = Number(value);
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) {
    throw new Error(`--days must be a whole number from 1 to ${MAX_DAYS}, not "${value}".`);
  }
  return days;
}

/** The whole command: checks, profile, then the report. Returns what to print. */
export async function computeCommand(
  options: ComputeOptions,
  ctx: ComputeContext,
): Promise<string> {
  const { profile } = await devopsSession(ctx, options.profile);
  const report = await computeReport({
    reader: ctx.makeReader(ctx.devops.region, profile),
    units: ctx.units,
    environments: ctx.environments,
    defaults: ctx.defaults,
    region: ctx.devops.region,
    days: options.days ?? DEFAULT_DAYS,
    now: ctx.now(),
  });
  return options.json === true ? JSON.stringify(report, null, 2) : renderCompute(report);
}

export const HELP = `Usage: pnpm release:compute [--days ${DEFAULT_DAYS}] [--json] [--profile <name>]

What each pipeline step (CodeBuild project) runs on, how long it takes and what it costs, over the
last --days days (default ${DEFAULT_DAYS}), with a suggestion only where the numbers justify one.
Prices: packages/release/src/pricing.ts (${PRICES_REGION}, ${PRICES_AS_OF}); rules: packages/release/src/compute.ts.

Read-only, devops account only: it reads CodeBuild projects and builds and changes nothing, so
agents may run it. To change a step's compute, edit the line a suggestion names and open a pull
request (platform/pipelines/README.md, "Compute").

  --days <n>        the window, 1 to ${MAX_DAYS} days
  --json            the same data as JSON
  --profile <name>  the AWS profile for the devops account (default: found by account ID)`;

async function main(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      days: { type: "string" },
      json: { type: "boolean", default: false },
      profile: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help === true) {
    console.log(HELP);
    return 0;
  }
  const days = parseDays(values.days);
  const json = values.json === true;
  // The repository the command runs in (pnpm runs root scripts from the root), and its config.
  const repoRoot = findRepoRoot(process.cwd());
  const { devops, environments, pipelines } = await loadRepoConfig(repoRoot);
  const runner = processRunner(repoRoot);
  const output = await computeCommand(
    { days, json, ...(values.profile !== undefined ? { profile: values.profile } : {}) },
    {
      runner,
      prompter: terminalPrompter(),
      devops,
      environments,
      defaults: pipelines.compute,
      units: findDeployUnits(repoRoot),
      configPath: awsConfigPath(process.env, homedir()),
      choicesPath: path.join(repoRoot, ".launchway", "profiles.local.json"),
      makeReader: (region, profile) => cliCodeBuild(runner, profile, region),
      now: () => new Date(),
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
    console.error(`release:compute: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
