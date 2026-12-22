/**
 * Approves, or rejects, the deploys waiting at an approval, from the terminal (design.md
 * section 6, "Stages"):
 *
 *   pnpm release:approve [<commit>] [--env <name>] [--reject "<reason>"] [--json] [--profile <name>]
 *
 * It needs only the devops account, like `release:status`: it finds every pipeline waiting at an
 * `Approve` action, reads what will change from the output variables of the `Prepare` action
 * before it (CloudFormation change sets prepared in that run, summarized per stack), shows it,
 * asks, and answers the approval (PutApprovalResult) with the person's AWS identity and the
 * commit. The pipeline then executes exactly those change sets. It never deploys anything itself.
 *
 * Only a person decides: answering (approving or rejecting) needs an interactive terminal, and
 * there is no option to answer without the question. Without a terminal, or with --json, it only
 * shows what is waiting.
 */
import { homedir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  type ActionExecutionDetail,
  CodePipelineClient,
  PutApprovalResultCommand,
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
  findDeployUnits,
  type Prompter,
  processRunner,
  terminalPrompter,
} from "@launchway/platform-shared";
import {
  type ChangeSummary,
  changeSetIds,
  decodeSummary,
  isNestedStackChange,
  isRisky,
  PREPARE_VARIABLES,
  printable,
  type StackSummary,
  totals,
} from "./change-summary.ts";
import {
  APPROVAL_ACTION,
  actionExecutions,
  approvalActionArn,
  commitOf,
  isAccessDenied,
  isPipelineNotFound,
  isSignInError,
  listExecutions,
  PREPARE_ACTION,
  pipelineState,
} from "./codepipeline.ts";
import { resolveCommit, shortSha } from "./git.ts";
import { devopsSession, signInMessage } from "./session.ts";

export const HELP = `Usage: pnpm release:approve [<commit>] [--env <name>] [--reject "<reason>"] [--json] [--profile <name>]

Finds every pipeline waiting at an approval for <commit> (default: the commit that is waiting),
shows exactly what will change in that environment (the CloudFormation change sets the pipeline
prepared), asks "Approve <env> for N pipelines? [y/N]", and records the answer in CodePipeline.
The pipeline then deploys exactly the changes shown. Needs only the devops account.

Approving and rejecting need a person at an interactive terminal: there is no option to answer
without the question. Without a terminal (a script, CI, an agent), the command only shows the
changes and exits with status 1, saying that a person must run it in their own terminal.

  <commit>             A commit ID (at least 7 characters) or a git ref. Required when
                       several commits are waiting and there is no terminal to ask in.
  --env <name>         Only the approvals of this environment.
  --reject "<reason>"  Reject instead of approving: the run stops there, and a newer run
                       waiting behind it can go through. Also asks first.
  --json               Print what is waiting as JSON. Never answers.
  --profile <name>     The AWS profile of the devops account.

Agents: never approve or reject a deploy on your own, and never to prod. You may run this
command (it then only shows the changes) and show the person its output; the person answers by
running it in their own terminal.`;

/** An environment the pipelines deploy to, from platform/config. */
export interface EnvironmentTarget {
  readonly name: string;
  readonly account: string;
  readonly region: string;
}

/** One pipeline waiting at an approval. */
export interface WaitingApproval {
  readonly pipeline: string;
  /** The stage, named after the environment. */
  readonly environment: string;
  readonly action: string;
  readonly token: string;
  readonly executionId: string;
  readonly commit?: string;
  readonly summary?: ChangeSummary;
  /** Why there is no summary to show. */
  readonly problem?: string;
}

export type ApprovalOutcome = "approved" | "rejected" | "not-answered" | "failed";

export interface ApprovalResult extends WaitingApproval {
  readonly outcome: ApprovalOutcome;
  readonly error?: string;
}

const startOf = (a: ActionExecutionDetail): number => a.startTime?.getTime() ?? 0;

/**
 * The summary the Prepare action of this run left for this approval: the latest successful
 * Prepare of the stage that started before the approval did (a stage retried with all its
 * actions prepares and asks again). It must describe this approval: this run's change set, this
 * pipeline's unit, the run's commit, and the stage's environment with its account and region in
 * platform/config. Otherwise there is only a problem, and nothing can be approved.
 */
function summaryFor(
  details: readonly ActionExecutionDetail[],
  where: {
    readonly pipeline: string;
    readonly stage: string;
    readonly executionId: string;
    readonly commit: string | undefined;
    readonly target: EnvironmentTarget | undefined;
  },
): { summary?: ChangeSummary; problem?: string } {
  const { pipeline, stage, executionId, commit, target } = where;
  const approval = details
    .filter((d) => d.stageName === stage && d.actionName === APPROVAL_ACTION)
    .sort((a, b) => startOf(b) - startOf(a))[0];
  const prepare = details
    .filter(
      (d) =>
        d.stageName === stage &&
        d.actionName === PREPARE_ACTION &&
        d.status === "Succeeded" &&
        (approval === undefined || startOf(d) <= startOf(approval)),
    )
    .sort((a, b) => startOf(b) - startOf(a))[0];
  if (prepare === undefined) {
    return {
      problem: `no ${PREPARE_ACTION} action succeeded in this run before the approval, so there is nothing to show (a pipeline from before terminal approvals: let platform-pipelines update it, or reject this run)`,
    };
  }
  const variables = prepare.output?.outputVariables ?? {};
  const encoded = variables[PREPARE_VARIABLES.summary];
  if (encoded === undefined || encoded === "") {
    return {
      problem: `the ${PREPARE_ACTION} action left no ${PREPARE_VARIABLES.summary} variable`,
    };
  }
  let summary: ChangeSummary;
  try {
    summary = decodeSummary(encoded);
  } catch (error) {
    return { problem: (error as Error).message };
  }
  // The name must be one Prepare made for this run (launchway-<execution ID>-<build number>),
  // and the summary must describe the change sets the Deploy action will execute.
  const ofThisRun = new RegExp(`^launchway-${executionId}-[1-9][0-9]{0,9}$`);
  if (
    !/^[0-9a-f-]{36}$/.test(executionId) ||
    !ofThisRun.test(summary.changeSet) ||
    variables[PREPARE_VARIABLES.changeSet] !== summary.changeSet
  ) {
    return {
      problem: `the prepared change set is ${summary.changeSet}, not one of this run (launchway-${executionId}-<build number>)`,
    };
  }
  if (variables[PREPARE_VARIABLES.changeSetIds] !== changeSetIds(summary)) {
    return {
      problem: `the ${PREPARE_VARIABLES.changeSetIds} variable, which the Deploy action executes from, doesn't list the change sets the summary describes`,
    };
  }
  if (target === undefined) {
    return {
      problem: `${stage} is not an environment in platform/config (or its account is still a placeholder), so the prepared changes can't be checked against it`,
    };
  }
  const mismatches = [
    summary.unit !== pipeline ? `unit ${summary.unit}, not this pipeline's ${pipeline}` : "",
    commit !== undefined && summary.commit !== commit
      ? `commit ${summary.commit}, not the run's ${commit}`
      : "",
    summary.environment !== target.name
      ? `environment ${summary.environment}, not ${target.name}`
      : "",
    summary.account !== target.account
      ? `account ${summary.account}, not ${target.name}'s ${target.account} in platform/config`
      : "",
    summary.region !== target.region
      ? `region ${summary.region}, not ${target.name}'s ${target.region} in platform/config`
      : "",
  ].filter((m) => m !== "");
  if (mismatches.length > 0) {
    return {
      problem: `the prepared changes are for another target (${mismatches.join("; ")}), so they don't describe this approval`,
    };
  }
  return { summary };
}

/** Every pipeline of `units` waiting at an approval, with what its approval would deploy. */
export async function findWaiting(
  client: CodePipelineClient,
  units: readonly string[],
  environments: readonly EnvironmentTarget[],
): Promise<WaitingApproval[]> {
  const waiting: WaitingApproval[] = [];
  for (const pipeline of units) {
    let state: Awaited<ReturnType<typeof pipelineState>>;
    try {
      state = await pipelineState(client, pipeline);
    } catch (error) {
      if (isPipelineNotFound(error)) continue;
      throw error;
    }
    let executions: Awaited<ReturnType<typeof listExecutions>> | null = null;
    for (const stage of state.stageStates ?? []) {
      const executionId = stage.latestExecution?.pipelineExecutionId;
      for (const action of stage.actionStates ?? []) {
        const token = action.latestExecution?.token;
        if (
          action.actionName !== APPROVAL_ACTION ||
          action.latestExecution?.status !== "InProgress" ||
          token === undefined ||
          executionId === undefined
        ) {
          continue;
        }
        executions ??= await listExecutions(client, pipeline);
        const execution = executions?.find((e) => e.pipelineExecutionId === executionId);
        const commit = execution === undefined ? undefined : commitOf(execution);
        const details = await actionExecutions(client, pipeline, executionId);
        const stageName = stage.stageName ?? "";
        waiting.push({
          pipeline,
          environment: stageName,
          action: APPROVAL_ACTION,
          token,
          executionId,
          ...(commit !== undefined ? { commit } : {}),
          ...summaryFor(details, {
            pipeline,
            stage: stageName,
            executionId,
            commit,
            target: environments.find((e) => e.name === stageName),
          }),
        });
      }
    }
  }
  return waiting;
}

// --- Rendering ----------------------------------------------------------------------------------

const SYMBOLS: Record<string, string> = { Add: "+", Modify: "~", Remove: "-" };

function changeLine(change: StackSummary["changes"][number]): string {
  const notes = [
    change.replacement === "True" ? "REPLACEMENT" : undefined,
    change.replacement === "Conditional" ? "MAY BE REPLACED" : undefined,
    change.policyAction !== undefined ? `policy ${change.policyAction}` : undefined,
    isNestedStackChange(change) ? "NESTED STACK: its own changes are not listed" : undefined,
  ].filter(Boolean);
  const mark = isRisky(change) ? "!" : (SYMBOLS[change.action] ?? "?");
  return `    ${mark} ${change.action.padEnd(8)} ${change.logicalId}  ${change.type}${notes.length > 0 ? `  ${notes.join(", ")}` : ""}`;
}

/** What happens to a risky resource, in words. */
function riskWords(change: StackSummary["changes"][number]): string {
  if (change.action === "Remove") {
    return change.policyAction === "Retain"
      ? "REMOVED from the stack (the resource itself is kept: Retain)"
      : `REMOVED (deleted${change.policyAction === "Snapshot" ? " after a snapshot" : ""})`;
  }
  if (change.action === "Dynamic")
    return "CHANGED in a way CloudFormation decides only at deploy time";
  if (isNestedStackChange(change) && change.replacement !== "True") {
    return `NESTED STACK CHANGED: what changes inside it (replacements and removals included) is not shown here; it is in the nested stack's own change set, in the CloudFormation console of the environment's account`;
  }
  if (change.replacement === "Conditional") {
    return "MAY BE REPLACED (CloudFormation decides at deploy time)";
  }
  return "REPLACED: a new resource is created and the old one deleted, with any data in it";
}

/** The changes of one environment's approvals, per pipeline and stack, with warnings at the end. */
export function renderApprovals(
  environment: string,
  approvals: readonly WaitingApproval[],
): string {
  const commit = approvals[0]?.commit;
  const lines = [
    `Waiting for approval in ${environment}, commit ${commit ?? "unknown"} (${approvals.length} pipeline${approvals.length === 1 ? "" : "s"}):`,
    "",
  ];
  const warnings: string[] = [];
  const allStacks: StackSummary[] = [];
  for (const approval of approvals) {
    const summary = approval.summary;
    if (summary === undefined) {
      lines.push(`${approval.pipeline}  execution ${approval.executionId}`);
      lines.push(`  ! What will change is unknown: ${approval.problem ?? "no summary"}.`, "");
      continue;
    }
    lines.push(
      `${approval.pipeline}  execution ${approval.executionId}  change set ${summary.changeSet} (prepared ${summary.preparedAt}, account ${summary.account}, ${summary.region})`,
    );
    if (approval.commit === undefined) {
      lines.push(
        `  Prepared for commit ${summary.commit} (CodePipeline no longer lists this run's commit, so it can't be checked).`,
      );
    }
    for (const stack of summary.stacks) {
      allStacks.push(stack);
      lines.push(
        `  ${stack.stackName}: ${stack.status === "no-changes" ? "no changes" : totals([stack])}`,
      );
      for (const change of stack.changes) {
        lines.push(changeLine(change));
        if (isRisky(change)) {
          warnings.push(
            `  ${approval.pipeline} / ${stack.stackName} / ${change.logicalId} (${change.type}): ${riskWords(change)}`,
          );
        }
      }
      if (stack.omitted > 0) {
        lines.push(
          `    (${stack.omitted} more change${stack.omitted === 1 ? "" : "s"} not shown: the list was too long for the pipeline's output variables; the ${PREPARE_ACTION} action's log has all of them)`,
        );
      }
      const shown = stack.changes.filter(
        (c) => c.action === "Remove" || c.replacement === "True" || c.replacement === "Conditional",
      ).length;
      const hidden = stack.replacements + stack.removals - shown;
      if (hidden > 0) {
        warnings.push(
          `  ${approval.pipeline} / ${stack.stackName}: ${hidden} more replacement${hidden === 1 ? "" : "s"} or removal${hidden === 1 ? "" : "s"}, not listed (see the ${PREPARE_ACTION} action's log)`,
        );
      }
    }
    lines.push("");
  }
  const stackCount = allStacks.length;
  lines.push(
    `Total in ${environment}: ${totals(allStacks)}, in ${stackCount} stack${stackCount === 1 ? "" : "s"} of ${approvals.length} pipeline${approvals.length === 1 ? "" : "s"}.`,
  );
  if (warnings.length > 0) {
    lines.push(
      "",
      `!!! WARNING: resources will be REPLACED or REMOVED in ${environment}, or may be:`,
      ...warnings.map((w) => `!!!${w}`),
    );
  }
  return lines.join("\n");
}

// --- The command --------------------------------------------------------------------------------

export interface ApproveOptions {
  readonly commit?: string;
  readonly env?: string;
  /** Reject with this reason instead of approving. */
  readonly reject?: string;
  readonly json?: boolean;
  readonly profile?: string;
}

export interface ApproveContext {
  readonly runner: CommandRunner;
  readonly prompter: Prompter;
  /**
   * Whether a person can answer questions: stdin is an interactive terminal. Answering (approving
   * or rejecting) needs it.
   */
  readonly interactive: boolean;
  readonly repoRoot: string;
  readonly devops: DevopsAccount;
  /** The units whose pipelines may wait for approval. */
  readonly units: readonly string[];
  /** The deployable environments of platform/config, in order: to group and check approvals. */
  readonly environments: readonly EnvironmentTarget[];
  readonly configPath: string;
  readonly choicesPath: string;
  readonly makeClient: (region: string, profile: string) => CodePipelineClient;
  /** Progress lines and the changes, as they come (stderr with --json). */
  readonly log: (line: string) => void;
}

/** The approval's summary in CodePipeline: who answered, for which commit and change set. */
export function approvalSummary(
  decision: "approve" | "reject",
  approver: string,
  approval: WaitingApproval,
  reason?: string,
): string {
  const commit =
    approval.commit ??
    (approval.summary !== undefined
      ? `${approval.summary.commit} (from the prepared changes)`
      : "unknown");
  const text =
    decision === "approve"
      ? `Approved with pnpm release:approve by ${approver} for commit ${commit}: change set ${approval.summary?.changeSet ?? "?"} (${approval.summary ? totals(approval.summary.stacks) : "?"}).`
      : `Rejected with pnpm release:approve by ${approver} for commit ${commit}: ${reason ?? ""}`;
  // ApprovalResult.summary: at most 512 characters.
  return text.length <= 512 ? text : `${text.slice(0, 509)}...`;
}

async function pickCommit(
  options: ApproveOptions,
  ctx: ApproveContext,
  waiting: readonly WaitingApproval[],
  canAsk: boolean,
): Promise<string | undefined> {
  const commits = [...new Set(waiting.map((w) => w.commit ?? "unknown"))];
  const describe = (commit: string) => {
    const of = waiting.filter((w) => (w.commit ?? "unknown") === commit);
    const envs = [...new Set(of.map((w) => w.environment))].join(", ");
    const prepared = [
      ...new Set(of.flatMap((w) => (w.summary ? [shortSha(w.summary.commit)] : []))),
    ];
    const label =
      commit !== "unknown"
        ? shortSha(commit)
        : `unknown${prepared.length > 0 ? ` (prepared for ${prepared.join(", ")})` : ""}`;
    return `${label} (${envs}: ${of.map((w) => w.pipeline).join(", ")})`;
  };
  const list = commits.map((c) => `  - ${describe(c)}`).join("\n");

  if (options.commit !== undefined) {
    const given = options.commit.trim();
    let matches: string[];
    // A commit ID prefix needs 7 characters, like git's short IDs; anything else (a shorter
    // ID, a branch, a tag) must resolve to a commit with git.
    if (/^[0-9a-f]{7,40}$/i.test(given)) {
      matches = commits.filter((c) => c.startsWith(given.toLowerCase()));
    } else {
      const sha = await resolveCommit(ctx.runner, given, ctx.repoRoot);
      matches = sha === undefined ? [] : commits.filter((c) => c === sha);
    }
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw new Error(
        `${given} matches several waiting commits; give more of the commit ID:\n${list}`,
      );
    }
    throw new Error(`no pipeline is waiting at an approval for ${given}. Waiting now:\n${list}`);
  }
  if (commits.length === 1) return commits[0];
  if (!canAsk) {
    throw new Error(
      `several commits are waiting at an approval and there is no terminal to ask in; pass the one you mean (pnpm release:approve <commit>):\n${list}`,
    );
  }
  const labels = commits.map(describe);
  const picked = await ctx.prompter.choose(
    "Several commits are waiting at an approval. Which one?",
    labels,
  );
  return commits[labels.indexOf(picked)];
}

async function answer(
  client: CodePipelineClient,
  ctx: ApproveContext,
  approver: string,
  decision: "approve" | "reject",
  approval: WaitingApproval,
  reason: string | undefined,
): Promise<ApprovalResult> {
  try {
    await client.send(
      new PutApprovalResultCommand({
        pipelineName: approval.pipeline,
        stageName: approval.environment,
        actionName: approval.action,
        token: approval.token,
        result: {
          status: decision === "approve" ? "Approved" : "Rejected",
          summary: approvalSummary(decision, approver, approval, reason),
        },
      }),
    );
    return { ...approval, outcome: decision === "approve" ? "approved" : "rejected" };
  } catch (error) {
    // By name first: an expired approval's message ("…or has expired") reads like a sign-in error.
    const name = (error as { name?: string }).name ?? "";
    const answeredOrExpired =
      name === "InvalidApprovalTokenException" || name === "ApprovalAlreadyCompletedException";
    if (!answeredOrExpired && !isAccessDenied(error) && isSignInError(error)) throw error;
    let message: string;
    if (isAccessDenied(error)) {
      message = `not allowed: ${approver} needs codepipeline:PutApprovalResult on ${approvalActionArn(ctx.devops.region, ctx.devops.account, approval.pipeline, approval.environment, approval.action)}. Ask the platform owners for it.`;
    } else if (answeredOrExpired) {
      message =
        "this approval was already answered or has expired (or the stage was retried since). Run the command again to see what is waiting now.";
    } else {
      message = (error as Error).message;
    }
    return { ...approval, outcome: "failed", error: message };
  }
}

/** The whole command. Returns what to print on stdout, and whether everything asked for worked. */
export async function approveCommand(
  options: ApproveOptions,
  ctx: ApproveContext,
): Promise<{ output: string; ok: boolean }> {
  const decision = options.reject !== undefined ? "reject" : "approve";
  if (decision === "reject" && options.reject?.trim() === "") {
    throw new Error('--reject needs a reason, such as --reject "superseded by a newer commit".');
  }
  // Only a person at a terminal answers; --json only shows what is waiting.
  const canAsk = ctx.interactive && options.json !== true;

  const { profile, arn } = await devopsSession(ctx, options.profile);
  const client = ctx.makeClient(ctx.devops.region, profile);
  const readDenied = (error: unknown): Error =>
    new Error(
      `${arn} may not read the pipelines: it needs codepipeline:GetPipelineState, codepipeline:ListPipelineExecutions and codepipeline:ListActionExecutions on arn:aws:codepipeline:${ctx.devops.region}:${ctx.devops.account}:<pipeline>. (${(error as Error).message})`,
    );

  let waiting: WaitingApproval[];
  try {
    waiting = await findWaiting(client, ctx.units, ctx.environments);
  } catch (error) {
    if (isSignInError(error)) throw new Error(signInMessage(profile));
    if (isAccessDenied(error)) throw readDenied(error);
    throw error;
  }

  // The approval tokens stay out of the output.
  const report = (results: readonly ApprovalResult[], commit?: string): string =>
    JSON.stringify(
      {
        ...(commit !== undefined ? { commit } : {}),
        decision,
        approver: arn,
        results: results.map(({ token: _token, ...rest }) => rest),
      },
      null,
      2,
    );

  if (waiting.length === 0) {
    const message = "Nothing is waiting at an approval.";
    return { output: options.json === true ? report([]) : message, ok: true };
  }

  const commit = await pickCommit(options, ctx, waiting, canAsk);
  let chosen = waiting.filter((w) => (w.commit ?? "unknown") === commit);
  if (options.env !== undefined) {
    const inEnv = chosen.filter((w) => w.environment === options.env);
    if (inEnv.length === 0) {
      throw new Error(
        `nothing is waiting for approval in ${options.env} for ${commit}; it is waiting in: ${[...new Set(chosen.map((w) => w.environment))].join(", ")}.`,
      );
    }
    chosen = inEnv;
  }
  const names = ctx.environments.map((e) => e.name);
  const order = (env: string) => {
    const i = names.indexOf(env);
    return i === -1 ? names.length : i;
  };
  const environments = [...new Set(chosen.map((w) => w.environment))].sort(
    (a, b) => order(a) - order(b),
  );

  const results: ApprovalResult[] = [];
  const verb = decision === "approve" ? "Approve" : "Reject";
  for (const environment of environments) {
    const group = chosen.filter((w) => w.environment === environment);
    ctx.log(printable(renderApprovals(environment, group)));
    ctx.log("");

    const question = `${verb} ${environment} for ${group.length} pipeline${group.length === 1 ? "" : "s"}?`;
    if (!canAsk) {
      ctx.log(
        options.json === true
          ? `Not answered: --json only shows what is waiting. To answer "${question}", a person runs pnpm release:approve without --json in their own terminal.`
          : `Not answered: approving or rejecting needs a person at an interactive terminal, and there is none here. A person must run this command in their own terminal to answer "${question}".`,
      );
      for (const approval of group) results.push({ ...approval, outcome: "not-answered" });
      continue;
    }
    const unknown = group.filter((w) => w.summary === undefined);
    if (decision === "approve" && unknown.length > 0) {
      throw new Error(
        `nothing was approved: what ${unknown.map((w) => w.pipeline).join(", ")} would deploy to ${environment} can't be shown or doesn't match this approval (see above). Reject it (--reject "<reason>") and let a new run prepare its changes.`,
      );
    }
    const go = await ctx.prompter.confirm(question);
    for (const approval of group) {
      if (!go) {
        results.push({ ...approval, outcome: "not-answered" });
        continue;
      }
      try {
        results.push(await answer(client, ctx, arn, decision, approval, options.reject));
      } catch (error) {
        throw new Error(signInMessage(profile), { cause: error });
      }
    }
  }

  if (options.json === true) {
    return { output: report(results, commit), ok: results.every((r) => r.outcome !== "failed") };
  }
  // Without a terminal nothing could be answered: that is not success.
  const ok = canAsk && results.every((r) => r.outcome !== "failed");
  const lines = results.map((r) => {
    const where = `${r.pipeline} (${r.environment})`;
    switch (r.outcome) {
      case "approved":
        return `Approved ${where}: the pipeline now deploys the change set shown.`;
      case "rejected":
        return `Rejected ${where}: the run stops here; a newer run waiting behind it can go through.`;
      case "not-answered":
        return `Not answered: ${where}.`;
      default:
        return `FAILED ${where}: ${r.error}`;
    }
  });
  return { output: lines.join("\n"), ok };
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      env: { type: "string" },
      reject: { type: "string" },
      json: { type: "boolean", default: false },
      profile: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help === true) {
    console.log(HELP);
    return 0;
  }
  const json = values.json === true;
  // The repository the command runs in (pnpm runs root scripts from the root), and its config.
  const repoRoot = findRepoRoot(process.cwd());
  const { devops, environments: configuredEnvironments } = await loadRepoConfig(repoRoot);
  const units = findDeployUnits(repoRoot)
    .filter((unit) => unit.kind !== "pipelines")
    .map((unit) => unit.name);
  const { output, ok } = await approveCommand(
    {
      ...(positionals[0] !== undefined ? { commit: positionals[0] } : {}),
      ...(values.env !== undefined ? { env: values.env } : {}),
      ...(values.reject !== undefined ? { reject: values.reject } : {}),
      json,
      ...(values.profile !== undefined ? { profile: values.profile } : {}),
    },
    {
      runner: processRunner(repoRoot),
      prompter: terminalPrompter(),
      interactive: process.stdin.isTTY === true,
      repoRoot,
      devops,
      units,
      environments: deployableEnvironments(configuredEnvironments).map(
        ({ name, account, region }) => ({ name, account, region }),
      ),
      configPath: awsConfigPath(process.env, homedir()),
      choicesPath: path.join(repoRoot, ".launchway", "profiles.local.json"),
      // The profile is set on the client, so credentials in environment variables are not used.
      makeClient: (region, profile) => new CodePipelineClient({ region, profile }),
      log: (line) => (json ? console.error(line) : console.log(line)),
    },
  );
  console.log(output);
  return ok ? 0 : 1;
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(`release:approve: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
