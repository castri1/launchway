/**
 * The steps of `.github/workflows/deploy.yml` (design.md section 6, "Deciding what to deploy"),
 * here rather than in shell so they are tested:
 *
 *   node packages/release/src/ci.ts plan --event <push|workflow_dispatch> --head <sha>
 *        [--before <sha>] [--base <sha>] --out <plan.json>
 *   node packages/release/src/ci.ts start --plan <plan.json> [--timeout-minutes 60]
 *        [--domain-timeout-minutes 30]
 *
 * `plan` needs no AWS access: it skips everything while the devops account in platform/config is
 * a placeholder, refuses a commit that is not on main, works out the affected deploy units and
 * writes the plan, the step outputs (`deploy`, `role-arn`, `region`) and the job summary.
 * `start` runs with the GitHub role's credentials (codepipeline Start/Get/List only):
 *
 * 1. When the plan says so, it starts the pipelines app first and waits for it. Updating a
 *    pipeline ends its executions in progress, including one waiting at an approval
 *    (https://docs.aws.amazon.com/codepipeline/latest/userguide/pipelines-edit.html), so it then
 *    starts again every other pipeline whose latest run the update ended (`findInterrupted`).
 * 2. It starts the domains' `domain-infra` units, and every unit that doesn't wait for one.
 * 3. A project whose domain's `domain-infra` unit started in this run starts once that run has
 *    deployed to the first environment, so the domain's shared resources (such as its flag
 *    parameters) exist before the project reads them (`startInOrder`).
 *
 * Each pipeline is pinned to the plan's commit. The GitHub role's session lasts one hour, so all
 * the waiting fits in `--timeout-minutes` (60).
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  CodePipelineClient,
  GetPipelineExecutionCommand,
  ListPipelineExecutionsCommand,
  type PipelineExecution,
  type PipelineExecutionSummary,
  StartPipelineExecutionCommand,
} from "@aws-sdk/client-codepipeline";
import {
  type DevopsAccount,
  findPlaceholders,
  findRepoRoot,
  loadRepoConfig,
} from "@launchway/config";
import {
  type CommandRunner,
  type DeployUnit,
  type DeployUnitKind,
  findDeployUnits,
  processRunner,
} from "@launchway/platform-shared";
import { type AffectedResult, computeAffected, describeAffected } from "./affected.ts";
import {
  actionExecutions,
  commitOf,
  consoleUrl,
  isPipelineNotFound,
  PIPELINES_DEPLOY_STAGE,
  pipelineState,
  SOURCE_ACTION,
  stageSucceeded,
} from "./codepipeline.ts";
import { isAncestor, isZeroSha, resolveCommit, shortSha } from "./git.ts";

/**
 * The role GitHub Actions assumes in the devops account, created by platform/accounts
 * (`GITHUB_ACTIONS_ROLE_NAME` in packages/accounts/src/devops.ts; a test keeps them equal). It
 * trusts only pushes to main of the configured repository, and may only start and read pipelines.
 */
export const GITHUB_ACTIONS_ROLE_NAME = "platform-github-actions";

/** The branch whose commits may be deployed. */
const MAIN = "refs/remotes/origin/main";

/** A deploy unit as the plan records it: enough to order the starts. */
export interface PlannedUnit {
  readonly name: string;
  readonly kind: DeployUnitKind;
  readonly domain?: string;
}

export interface Plan {
  readonly sha: string;
  readonly base: string | null;
  readonly region: string;
  readonly account: string;
  readonly units: string[];
  readonly pipelinesFirst: boolean;
  readonly pipelinesUnit: string | null;
  /** Every deploy unit of the checked-out commit (each has a pipeline), affected or not. */
  readonly deployUnits: PlannedUnit[];
  /** The first environment in platform/config order: where a domain's infra deploys first. */
  readonly firstEnvironment: string | null;
}

/** Where a step writes for GitHub: the step outputs, the job summary, and the log. */
export interface Reporter {
  output(name: string, value: string): void;
  summary(markdown: string): void;
  log(line: string): void;
}

export function githubReporter(env: NodeJS.ProcessEnv): Reporter {
  return {
    output(name, value) {
      if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`);
      else console.log(`output ${name}=${value}`);
    },
    summary(markdown) {
      if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
      else console.log(markdown);
    },
    log: (line) => console.log(line),
  };
}

export function roleArn(account: DevopsAccount): string {
  return `arn:aws:iam::${account.account}:role/${GITHUB_ACTIONS_ROLE_NAME}`;
}

export interface PlanOptions {
  readonly event: string;
  readonly head: string;
  /** `github.event.before` on a push. */
  readonly before?: string;
  /** The `base` input of a manual run; empty means every unit. */
  readonly base?: string;
  readonly out: string;
}

export interface PlanContext {
  readonly runner: CommandRunner;
  readonly repoRoot: string;
  readonly devops: DevopsAccount;
  readonly reporter: Reporter;
  /**
   * The head commit of the last successful run of this workflow for a push, if it can be found:
   * the last commit whose pipelines were started. Undefined otherwise.
   */
  readonly lastDeployed: () => Promise<string | undefined>;
  readonly affected?: typeof computeAffected;
  /** Default: `findDeployUnits`. */
  readonly findUnits?: (root: string) => DeployUnit[];
  /** The environments' names in order, from the repository's config. */
  readonly environments: readonly string[];
}

/** Works out the plan; returns it, or undefined when nothing is to be started. */
export async function plan(options: PlanOptions, ctx: PlanContext): Promise<Plan | undefined> {
  const { runner, repoRoot, reporter } = ctx;
  reporter.output("deploy", "false");

  const problems = findPlaceholders(ctx.devops);
  if (problems.length > 0) {
    reporter.summary(
      [
        "## Deploy: skipped",
        "",
        "The devops account in `platform/config/environments.ts` still holds placeholder values, so the accounts and pipelines don't exist yet. No pipeline was started; this run succeeds on purpose.",
        "",
        ...problems.map((p) => `- ${p}`),
        "",
        "Once the accounts are set up (`platform/accounts/README.md`) and the config holds their real values, pushes to main start the affected pipelines.",
      ].join("\n"),
    );
    reporter.log("The devops account is a placeholder: nothing to deploy.");
    return undefined;
  }

  const head = await resolveCommit(runner, options.head, repoRoot);
  if (head === undefined) throw new Error(`${options.head} is not a commit in this clone.`);
  if (!(await isAncestor(runner, head, MAIN, repoRoot))) {
    throw new Error(
      `${head} is not on main (origin/main). Only commits on main are deployed: they went through a reviewed pull request.`,
    );
  }

  let base: string | undefined;
  if (options.event === "push") {
    base = options.before;
    // A run waiting for the deploy concurrency group is cancelled when a newer one queues, so
    // `before` can skip a push. Start from the last commit whose pipelines were started instead.
    const last = await ctx.lastDeployed().catch((error: Error) => {
      reporter.log(`Could not read the last successful deploy run: ${error.message}`);
      return undefined;
    });
    if (last !== undefined && last !== head) {
      const known = await resolveCommit(runner, last, repoRoot);
      if (known !== undefined && (await isAncestor(runner, known, head, repoRoot))) {
        if (options.before === undefined || known !== options.before) {
          reporter.log(
            `Comparing with ${shortSha(known)}, the last commit whose pipelines were started (the push's previous commit is ${options.before ?? "unknown"}).`,
          );
        }
        base = known;
      }
    }
  } else {
    base = options.base;
  }
  if (base !== undefined && (base.trim() === "" || isZeroSha(base))) base = undefined;

  const affect = ctx.affected ?? computeAffected;
  const result: AffectedResult = await affect(
    { runner, repoRoot, log: reporter.log },
    { ...(base !== undefined ? { base } : {}), head },
  );
  for (const line of describeAffected(result)) reporter.log(line);

  if (result.units.length === 0) {
    reporter.summary(
      [
        "## Deploy: nothing to start",
        "",
        `No deploy unit is affected by ${rangeText(result)}, so no pipeline was started.`,
      ].join("\n"),
    );
    return undefined;
  }

  const findUnits = ctx.findUnits ?? findDeployUnits;
  const environmentNames = ctx.environments;
  const planned: Plan = {
    sha: head,
    base: result.base,
    region: ctx.devops.region,
    account: ctx.devops.account,
    units: result.units,
    pipelinesFirst: result.pipelinesFirst,
    pipelinesUnit: result.pipelinesUnit,
    deployUnits: findUnits(repoRoot).map((unit) => ({
      name: unit.name,
      kind: unit.kind,
      ...(unit.domain !== undefined ? { domain: unit.domain } : {}),
    })),
    firstEnvironment: environmentNames[0] ?? null,
  };
  writeFileSync(options.out, `${JSON.stringify(planned, null, 2)}\n`);
  reporter.output("deploy", "true");
  reporter.output("role-arn", roleArn(ctx.devops));
  reporter.output("region", ctx.devops.region);
  reporter.summary(
    [
      `## Deploy ${shortSha(head)}`,
      "",
      `Affected by ${rangeText(result)}: ${result.units.map((u) => `\`${u}\``).join(", ")}.`,
      ...(result.reason !== "diff"
        ? ["", `Every unit is included: ${describeAffected(result)[0]}`]
        : []),
      ...(result.pipelinesFirst
        ? [
            "",
            `\`${result.pipelinesUnit}\` starts first; the others start once it has succeeded${result.addedUnits.length > 0 ? ` (new units: ${result.addedUnits.join(", ")})` : ""}.`,
          ]
        : []),
    ].join("\n"),
  );
  return planned;
}

function rangeText(result: AffectedResult): string {
  return result.base === null
    ? `\`${shortSha(result.head)}\``
    : `\`${shortSha(result.base)}..${shortSha(result.head)}\``;
}

export interface StartContext {
  readonly client: CodePipelineClient;
  readonly reporter: Reporter;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  readonly pollMs?: number;
  /** Every wait of a `start` together ends by then (the GitHub role's session is one hour). */
  readonly timeoutMs?: number;
  /** How long a project waits for its domain's infra to deploy to the first environment. */
  readonly domainTimeoutMs?: number;
  /** Whether `ancestor` is `descendant` or one of its ancestors (git). Default: only if equal. */
  readonly isAncestor?: (ancestor: string, descendant: string) => Promise<boolean>;
}

const DEFAULT_TIMEOUT_MS = 60 * 60_000;
const DEFAULT_DOMAIN_TIMEOUT_MS = 30 * 60_000;
/** How long to wait for runs the pipelines update is ending to finish their running actions. */
const RESTART_WAIT_MS = 30 * 60_000;
/** Allowance for the difference between this machine's clock and CodePipeline's. */
const CLOCK_SKEW_MS = 60_000;

const sleeper = (ctx: StartContext) =>
  ctx.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

export interface Started {
  readonly unit: string;
  readonly executionId: string;
}

async function startOne(client: CodePipelineClient, unit: string, sha: string): Promise<string> {
  const response = await client.send(
    new StartPipelineExecutionCommand({
      name: unit,
      sourceRevisions: [
        { actionName: SOURCE_ACTION, revisionType: "COMMIT_ID", revisionValue: sha },
      ],
    }),
  );
  if (!response.pipelineExecutionId)
    throw new Error(`${unit}: CodePipeline returned no execution ID`);
  return response.pipelineExecutionId;
}

const missingMessage = (unit: string) =>
  `pipeline ${unit} doesn't exist in the devops account. The pipelines app (platform/pipelines) must be deployed first: it creates one pipeline per deploy unit.`;

/** How often, and how many times, to ask again for an execution CodePipeline doesn't show yet. */
const NOT_VISIBLE_RETRY_MS = 5_000;
const NOT_VISIBLE_ATTEMPTS = 12;

/**
 * GetPipelineExecution, asking again for up to a minute while CodePipeline answers that an
 * execution it has just started does not exist: a new execution can take a few seconds to
 * become visible (seen on the first real deploy).
 */
export async function getExecution(
  client: StartContext["client"],
  sleep: (ms: number) => Promise<void>,
  unit: string,
  executionId: string,
): Promise<PipelineExecution | undefined> {
  for (let attempt = 1; ; attempt++) {
    try {
      const { pipelineExecution } = await client.send(
        new GetPipelineExecutionCommand({ pipelineName: unit, pipelineExecutionId: executionId }),
      );
      return pipelineExecution;
    } catch (error) {
      const notVisible = (error as { name?: string }).name === "PipelineExecutionNotFoundException";
      if (!notVisible || attempt >= NOT_VISIBLE_ATTEMPTS) throw error;
      await sleep(NOT_VISIBLE_RETRY_MS);
    }
  }
}

/**
 * Waits for an execution to succeed; throws when it ends otherwise or takes too long. With
 * `deployStage`, an execution that ends as failed or cancelled still counts when every action of
 * that stage succeeded: when the pipelines app updates its own pipeline, CodePipeline ends the
 * running execution although the deployment went through
 * (https://docs.aws.amazon.com/codepipeline/latest/userguide/pipelines-edit.html).
 */
export async function waitForSuccess(
  ctx: StartContext,
  unit: string,
  executionId: string,
  deployStage?: string,
): Promise<void> {
  const sleep = sleeper(ctx);
  const now = ctx.now ?? Date.now;
  const poll = ctx.pollMs ?? 20_000;
  const deadline = now() + (ctx.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  for (;;) {
    const pipelineExecution = await getExecution(ctx.client, sleep, unit, executionId);
    const status = pipelineExecution?.status ?? "Unknown";
    if (status === "Succeeded") return;
    if (status !== "InProgress" && status !== "Stopping") {
      if (
        deployStage !== undefined &&
        (await stageSucceeded(ctx.client, unit, executionId, deployStage))
      ) {
        ctx.reporter.log(
          `${unit} execution ${executionId} ended as ${status}, but its ${deployStage} stage succeeded (it updated its own pipeline): counting it as deployed.`,
        );
        return;
      }
      throw new Error(
        `${unit} execution ${executionId} ended as ${status}${pipelineExecution?.statusSummary ? `: ${pipelineExecution.statusSummary}` : ""}. The other pipelines were not started. Fix the pipelines app, then run this workflow again (Actions → deploy → Run workflow).`,
      );
    }
    if (now() >= deadline) {
      throw new Error(
        `${unit} execution ${executionId} is still ${status} after ${Math.round((ctx.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 60_000)} minutes. The other pipelines were not started. Once it has succeeded, run this workflow again (Actions → deploy → Run workflow).`,
      );
    }
    await sleep(poll);
  }
}

/** A unit whose latest run the pipelines app's update ended, to start again. */
export interface Interrupted {
  readonly unit: string;
  /** The ended execution. */
  readonly executionId: string;
  /** The commit to start it on: the plan's, or the ended run's own when that one is newer. */
  readonly sha: string;
}

const ENDED_BY_UPDATE = new Set(["Failed", "Cancelled", "Stopped"]);
const RUNNING = new Set(["InProgress", "Stopping"]);

/**
 * The pipelines whose latest run the pipelines app's update ended. When a pipeline is updated,
 * CodePipeline lets the running actions finish, then fails or cancels its executions in progress
 * (https://docs.aws.amazon.com/codepipeline/latest/userguide/pipelines-edit.html), including one
 * waiting at an approval, and nothing starts them again.
 *
 * A unit counts when its pipeline was updated after `since` (`updated` in its state), and its
 * latest execution started before that update, then ended as failed, cancelled or stopped, not by
 * a person's stop (`stopTrigger`), and without a failed action (a real failure, which alerted).
 * A run still finishing its actions is waited for, until `deadline`. Units in `skip` (those the
 * plan starts anyway) and missing pipelines are left out.
 *
 * Each is started on the plan's commit, which contains the ended run's commit on a push; on a
 * manual run of an earlier commit, on the ended run's own commit, so nothing goes back.
 */
export async function findInterrupted(
  planned: Plan,
  ctx: StartContext,
  since: number,
  deadline: number,
  skip: ReadonlySet<string>,
): Promise<{ interrupted: Interrupted[]; problems: { unit: string; message: string }[] }> {
  const { client, reporter } = ctx;
  const now = ctx.now ?? Date.now;
  const isAncestor = ctx.isAncestor ?? (async (a: string, b: string) => a === b);
  const interrupted: Interrupted[] = [];
  const problems: { unit: string; message: string }[] = [];

  // Unit → the execution the update is ending, while it finishes its running actions.
  const pending = new Map<string, string>();
  for (const unit of planned.deployUnits) {
    if (unit.kind === "pipelines" || skip.has(unit.name)) continue;
    let updated: Date | undefined;
    try {
      updated = (await pipelineState(client, unit.name)).updated;
    } catch (error) {
      if (isPipelineNotFound(error)) continue;
      throw error;
    }
    if (updated === undefined || updated.getTime() < since - CLOCK_SKEW_MS) continue;
    const latest = await latestExecution(ctx, unit.name);
    const started = latest?.startTime?.getTime();
    if (latest?.pipelineExecutionId === undefined || started === undefined) continue;
    if (started >= updated.getTime()) continue;
    pending.set(unit.name, latest.pipelineExecutionId);
  }

  const sleep = sleeper(ctx);
  for (;;) {
    for (const [unit, executionId] of [...pending]) {
      const execution = (await recentExecutions(ctx, unit)).find(
        (e) => e.pipelineExecutionId === executionId,
      );
      const status = execution?.status ?? "Unknown";
      if (execution !== undefined && RUNNING.has(status)) continue;
      pending.delete(unit);
      if (execution === undefined || !ENDED_BY_UPDATE.has(status)) continue;
      if (execution.stopTrigger !== undefined) {
        reporter.log(
          `${unit}: its run ${executionId} was stopped by a person; not starting it again.`,
        );
        continue;
      }
      const actions = await actionExecutions(client, unit, executionId);
      if (actions.some((a) => a.status === "Failed")) continue;
      const commit = commitOf(execution);
      if (commit === undefined) {
        problems.push({
          unit,
          message: `the pipelines update ended run ${executionId}, whose commit is unknown; start it again by hand.`,
        });
        continue;
      }
      const sha = (await isAncestor(commit, planned.sha)) ? planned.sha : commit;
      reporter.log(
        `${unit}: the pipelines update ended run ${executionId} (${status}, commit ${shortSha(commit)}); starting it again on ${shortSha(sha)}.`,
      );
      interrupted.push({ unit, executionId, sha });
    }
    if (pending.size === 0) break;
    if (now() >= deadline) {
      for (const [unit, executionId] of pending) {
        problems.push({
          unit,
          message: `run ${executionId} was still finishing after the pipelines update; if it ends without succeeding, start it again (Actions → deploy → Run workflow).`,
        });
      }
      break;
    }
    await sleep(ctx.pollMs ?? 20_000);
  }
  return { interrupted, problems };
}

async function recentExecutions(
  ctx: StartContext,
  unit: string,
): Promise<PipelineExecutionSummary[]> {
  const page = await ctx.client.send(
    new ListPipelineExecutionsCommand({ pipelineName: unit, maxResults: 10 }),
  );
  return page.pipelineExecutionSummaries ?? [];
}

async function latestExecution(
  ctx: StartContext,
  unit: string,
): Promise<PipelineExecutionSummary | undefined> {
  return (await recentExecutions(ctx, unit))[0];
}

/** Starts the plan's pipelines. Returns the exit code: 1 if any pipeline couldn't be started. */
export async function start(planned: Plan, ctx: StartContext): Promise<number> {
  const { client, reporter } = ctx;
  const now = ctx.now ?? Date.now;
  const deadline = now() + (ctx.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const started: Started[] = [];
  const restarted: Interrupted[] = [];
  const failed: { unit: string; message: string }[] = [];
  const rows = () =>
    started.map(
      ({ unit, executionId }) =>
        `| \`${unit}\` | \`${executionId}\` | [open](${consoleUrl(planned.region, unit, executionId)}) |`,
    );
  const writeSummary = () =>
    reporter.summary(
      [
        "",
        "| Pipeline | Execution | Console |",
        "|---|---|---|",
        ...rows(),
        ...failed.map(({ unit, message }) => `| \`${unit}\` | not started: ${message} | |`),
        ...(restarted.length > 0
          ? [
              "",
              `Started again, because the pipelines update ended their runs: ${restarted.map((r) => `\`${r.unit}\` (was \`${r.executionId}\`)`).join(", ")}.`,
            ]
          : []),
        "",
        `Follow it with \`pnpm release:status ${planned.sha}\` (shows which environment each pipeline has reached, so you know where a feature flag can be turned on).`,
      ].join("\n"),
    );

  // Unit → the commit to start it on.
  const pins = new Map<string, string>(planned.units.map((unit) => [unit, planned.sha]));
  if (planned.pipelinesFirst && planned.pipelinesUnit !== null) {
    const unit = planned.pipelinesUnit;
    pins.delete(unit);
    const since = now();
    let executionId: string;
    try {
      executionId = await startOne(client, unit, planned.sha);
    } catch (error) {
      const message = isPipelineNotFound(error)
        ? `${missingMessage(unit)} Its own pipeline is created when a person deploys it the first time (platform/pipelines/README.md).`
        : (error as Error).message;
      failed.push({ unit, message });
      writeSummary();
      throw new Error(`${message} The other pipelines were not started.`);
    }
    started.push({ unit, executionId });
    reporter.log(`Started ${unit} (${executionId}); waiting for it to succeed before the others.`);
    try {
      await waitForSuccess(
        { ...ctx, timeoutMs: Math.max(0, deadline - now()) },
        unit,
        executionId,
        PIPELINES_DEPLOY_STAGE,
      );
    } catch (error) {
      writeSummary();
      throw error;
    }
    reporter.log(`${unit} succeeded.`);

    const found = await findInterrupted(
      planned,
      ctx,
      since,
      Math.min(deadline, now() + RESTART_WAIT_MS),
      new Set([...pins.keys(), unit]),
    );
    failed.push(...found.problems);
    for (const r of found.interrupted) {
      restarted.push(r);
      pins.set(r.unit, r.sha);
    }
  }

  await startInOrder(planned, ctx, pins, deadline, started, failed);
  writeSummary();
  if (failed.length > 0) {
    reporter.log(
      `${failed.length} pipeline(s) could not be started: ${failed.map((f) => f.unit).join(", ")}.`,
    );
    return 1;
  }
  return 0;
}

/**
 * Starts the pinned units: each domain's `domain-infra` unit and every unit that doesn't wait for
 * one at once; then each project of a domain whose `domain-infra` unit started here, once that
 * run's first environment stage (in platform/config order) has succeeded. A project whose domain
 * infra fails, or doesn't get there in time, is not started.
 */
async function startInOrder(
  planned: Plan,
  ctx: StartContext,
  pins: ReadonlyMap<string, string>,
  deadline: number,
  started: Started[],
  failed: { unit: string; message: string }[],
): Promise<void> {
  const { client, reporter } = ctx;
  const now = ctx.now ?? Date.now;
  const info = new Map(planned.deployUnits.map((unit) => [unit.name, unit]));
  const units = [...pins.keys()];

  const startUnit = async (unit: string): Promise<string | undefined> => {
    try {
      const executionId = await startOne(client, unit, pins.get(unit) as string);
      started.push({ unit, executionId });
      reporter.log(`Started ${unit}: ${executionId}`);
      return executionId;
    } catch (error) {
      const message = isPipelineNotFound(error) ? missingMessage(unit) : (error as Error).message;
      failed.push({ unit, message });
      reporter.log(`Could not start ${unit}: ${message}`);
      return undefined;
    }
  };

  const infraOf = new Map<string, string>(); // domain → its domain-infra unit, when pinned
  for (const unit of units) {
    const u = info.get(unit);
    if (u?.kind === "domain-infra" && u.domain !== undefined) infraOf.set(u.domain, unit);
  }
  const waitsFor = (unit: string): string | undefined => {
    const u = info.get(unit);
    return u?.kind === "project" && u.domain !== undefined ? infraOf.get(u.domain) : undefined;
  };

  const gated = new Map<string, string[]>(); // domain-infra unit → its projects
  const infraFirst = units.filter((unit) => info.get(unit)?.kind === "domain-infra");
  const right = units.filter((unit) => !infraFirst.includes(unit) && waitsFor(unit) === undefined);
  for (const unit of units) {
    const infra = waitsFor(unit);
    if (infra !== undefined) gated.set(infra, [...(gated.get(infra) ?? []), unit]);
  }

  const pending = new Map<string, string>(); // domain-infra unit → its execution
  for (const unit of infraFirst) {
    const executionId = await startUnit(unit);
    const projects = gated.get(unit) ?? [];
    if (projects.length === 0) continue;
    if (executionId === undefined) {
      for (const project of projects) {
        failed.push({
          unit: project,
          message: `${unit}, its domain's infra, could not be started; it deploys after it.`,
        });
      }
    } else {
      pending.set(unit, executionId);
    }
  }
  for (const unit of right) await startUnit(unit);
  if (pending.size === 0) return;

  const env = planned.firstEnvironment;
  const sleep = sleeper(ctx);
  const until = Math.min(deadline, now() + (ctx.domainTimeoutMs ?? DEFAULT_DOMAIN_TIMEOUT_MS));
  const minutes = Math.round((until - now()) / 60_000);
  for (const [infra, executionId] of pending) {
    reporter.log(
      `Waiting for ${infra} (${executionId}) to deploy to ${env ?? "its first environment"} before starting ${(gated.get(infra) ?? []).join(", ")}.`,
    );
  }
  const notStarted = (infra: string, why: string) => {
    for (const project of gated.get(infra) ?? []) {
      failed.push({
        unit: project,
        message: `${infra}, its domain's infra, ${why}; the project deploys after it. Once it has deployed to ${env ?? "the first environment"}, run this workflow again (Actions → deploy → Run workflow).`,
      });
    }
  };
  for (;;) {
    for (const [infra, executionId] of [...pending]) {
      const pipelineExecution = await getExecution(client, sleep, infra, executionId);
      const status = pipelineExecution?.status ?? "Unknown";
      const ready =
        status === "Succeeded" ||
        (env !== null && (await stageSucceeded(client, infra, executionId, env)));
      if (ready) {
        pending.delete(infra);
        reporter.log(`${infra} has deployed to ${env ?? "its environments"}.`);
        for (const project of gated.get(infra) ?? []) await startUnit(project);
      } else if (!RUNNING.has(status)) {
        pending.delete(infra);
        notStarted(
          infra,
          `ended as ${status} (execution ${executionId}) before deploying to ${env}`,
        );
      }
    }
    if (pending.size === 0) return;
    if (now() >= until) {
      for (const [infra, executionId] of pending) {
        notStarted(
          infra,
          `had not deployed to ${env} after ${minutes} minutes (execution ${executionId}; it may be waiting for an approval)`,
        );
      }
      return;
    }
    await sleep(ctx.pollMs ?? 20_000);
  }
}

/**
 * The head commit of the last successful run of this workflow for a push to main, through the
 * GitHub API (needs `actions: read`).
 */
export async function lastSuccessfulPush(
  env: NodeJS.ProcessEnv,
  workflow: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | undefined> {
  const token = env.GITHUB_TOKEN;
  const repository = env.GITHUB_REPOSITORY;
  if (!token || !repository) return undefined;
  const api = env.GITHUB_API_URL ?? "https://api.github.com";
  const url = `${api}/repos/${repository}/actions/workflows/${encodeURIComponent(workflow)}/runs?branch=main&event=push&status=success&per_page=1`;
  const response = await fetchImpl(url, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "x-github-api-version": "2022-11-28",
    },
  });
  if (!response.ok) throw new Error(`GitHub API answered ${response.status} for ${url}`);
  const body = (await response.json()) as { workflow_runs?: { head_sha?: string }[] };
  return body.workflow_runs?.[0]?.head_sha;
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  // The repository the workflow runs in: it runs this from the root.
  const repoRoot = findRepoRoot(process.cwd());
  const reporter = githubReporter(process.env);

  if (command === "plan") {
    const { values } = parseArgs({
      args: rest,
      options: {
        event: { type: "string" },
        head: { type: "string" },
        before: { type: "string" },
        base: { type: "string" },
        out: { type: "string" },
        workflow: { type: "string", default: "deploy.yml" },
      },
    });
    if (!values.event || !values.head || !values.out) {
      throw new Error(
        "usage: ci.ts plan --event <event> --head <sha> [--before <sha>] [--base <sha>] --out <file>",
      );
    }
    const { devops, environments } = await loadRepoConfig(repoRoot);
    await plan(
      {
        event: values.event,
        head: values.head,
        out: values.out,
        ...(values.before ? { before: values.before } : {}),
        ...(values.base !== undefined ? { base: values.base } : {}),
      },
      {
        runner: processRunner(repoRoot),
        repoRoot,
        devops,
        environments: environments.map((e) => e.name),
        reporter,
        lastDeployed: () => lastSuccessfulPush(process.env, values.workflow as string),
      },
    );
    return 0;
  }

  if (command === "start") {
    const { values } = parseArgs({
      args: rest,
      options: {
        plan: { type: "string" },
        "timeout-minutes": { type: "string", default: "60" },
        "domain-timeout-minutes": { type: "string", default: "30" },
      },
    });
    if (!values.plan) {
      throw new Error(
        "usage: ci.ts start --plan <file> [--timeout-minutes <n>] [--domain-timeout-minutes <n>]",
      );
    }
    const planned = JSON.parse(readFileSync(values.plan, "utf8")) as Plan;
    // Credentials come from the environment, set by aws-actions/configure-aws-credentials.
    const client = new CodePipelineClient({ region: planned.region });
    return start(planned, {
      client,
      reporter,
      timeoutMs: Number(values["timeout-minutes"]) * 60_000,
      domainTimeoutMs: Number(values["domain-timeout-minutes"]) * 60_000,
      isAncestor: (ancestor, descendant) =>
        isAncestor(processRunner(repoRoot), ancestor, descendant, repoRoot),
    });
  }

  throw new Error("usage: ci.ts plan|start …");
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(`deploy: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
