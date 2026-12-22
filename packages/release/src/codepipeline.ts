/**
 * What the release tools read from and start in CodePipeline (V2), in the devops account. Every
 * deploy unit's pipeline is named after the unit and has a source action named `Source`
 * (platform/pipelines). Its stages are `Source`, `Build`, then one stage per environment named
 * after it (`staging`, `prod`). An environment's stage runs `Deploy`; when the environment needs
 * approval, it runs `Prepare` (change sets), `Approve` (manual) and `Deploy` (executes the
 * prepared change sets), in that order. The pipelines app's own pipeline ends with a `devops`
 * stage.
 * Executions run in SUPERSEDED mode: a newer one replaces one waiting to enter a stage, but not one
 * waiting at an approval; it queues behind it instead.
 */
import {
  type ActionExecutionDetail,
  type CodePipelineClient,
  GetPipelineStateCommand,
  type GetPipelineStateCommandOutput,
  ListActionExecutionsCommand,
  ListPipelineExecutionsCommand,
  type PipelineExecutionSummary,
  type StageState,
} from "@aws-sdk/client-codepipeline";

/** The source action every pipeline has; the deploy workflow pins its commit. */
export const SOURCE_ACTION = "Source";

/**
 * The actions of an environment stage that needs approval, in order (PREPARE_ACTION,
 * APPROVAL_ACTION and DEPLOY_ACTION in packages/pipelines/src/pipeline.ts).
 */
export const PREPARE_ACTION = "Prepare";
export const APPROVAL_ACTION = "Approve";
export const DEPLOY_ACTION = "Deploy";

/** The ARN IAM checks for PutApprovalResult: the approval action of a pipeline's stage. */
export function approvalActionArn(
  region: string,
  account: string,
  pipeline: string,
  stage: string,
  action = APPROVAL_ACTION,
): string {
  return `arn:aws:codepipeline:${region}:${account}:${pipeline}/${stage}/${action}`;
}

/** Whether an AWS SDK error means the caller lacks an IAM permission. */
export function isAccessDenied(error: unknown): boolean {
  const { name = "", message = "" } = (error ?? {}) as { name?: string; message?: string };
  return (
    name === "AccessDeniedException" ||
    name === "AccessDenied" ||
    /not authorized to perform|AccessDenied/i.test(message)
  );
}

/**
 * The stage of the pipelines app's own pipeline (`platform-pipelines`) that deploys it to the
 * devops account.
 */
export const PIPELINES_DEPLOY_STAGE = "devops";

/**
 * Only the latest attempt of each action: a retried stage ("Retry failed actions", "Retry all
 * actions") runs actions again in the same execution, so an approval rejected then approved on
 * retry, or a Deploy that failed then succeeded, counts by its last attempt. The latest is the one
 * that started last; with equal start times, the one listed first (ListActionExecutions lists the
 * newest first).
 */
export function latestAttempts(actions: readonly ActionExecutionDetail[]): ActionExecutionDetail[] {
  const latest = new Map<string, ActionExecutionDetail>();
  for (const action of actions) {
    const key = `${action.stageName ?? ""}/${action.actionName ?? ""}`;
    const seen = latest.get(key);
    const start = action.startTime?.getTime() ?? 0;
    if (seen === undefined || start > (seen.startTime?.getTime() ?? 0)) latest.set(key, action);
  }
  return [...latest.values()];
}

/** Whether the latest attempt of every action of `stage` succeeded in this execution (and the stage ran at all). */
export async function stageSucceeded(
  client: CodePipelineClient,
  pipeline: string,
  executionId: string,
  stage: string,
): Promise<boolean> {
  const actions = latestAttempts(await actionExecutions(client, pipeline, executionId)).filter(
    (a) => a.stageName === stage,
  );
  return actions.length > 0 && actions.every((a) => a.status === "Succeeded");
}

/** The commit an execution was started for (the `Source` action's revision). */
export function commitOf(execution: PipelineExecutionSummary): string | undefined {
  const revisions = execution.sourceRevisions ?? [];
  return (
    revisions.find((r) => r.actionName === SOURCE_ACTION)?.revisionId ?? revisions[0]?.revisionId
  );
}

export function isPipelineNotFound(error: unknown): boolean {
  return (error as { name?: string } | undefined)?.name === "PipelineNotFoundException";
}

const SIGN_IN_ERROR =
  /expired|aws sso login|SSO session|Token is invalid|UnauthorizedSSOToken|InvalidGrant|ExpiredToken|Could not load credentials|refresh/i;

/** Whether an AWS SDK error means the person must sign in again. */
export function isSignInError(error: unknown): boolean {
  const { name = "", message = "" } = (error ?? {}) as { name?: string; message?: string };
  return (
    name === "CredentialsProviderError" ||
    name === "ExpiredTokenException" ||
    name === "UnrecognizedClientException" ||
    SIGN_IN_ERROR.test(message)
  );
}

export function consoleUrl(region: string, pipeline: string, executionId?: string): string {
  const base = `https://${region}.console.aws.amazon.com/codesuite/codepipeline/pipelines/${encodeURIComponent(pipeline)}`;
  return executionId === undefined
    ? `${base}/view?region=${region}`
    : `${base}/executions/${executionId}/timeline?region=${region}`;
}

/**
 * The pipeline's most recent executions, newest first (at most `limit`), or `undefined` when the
 * pipeline doesn't exist.
 */
export async function listExecutions(
  client: CodePipelineClient,
  pipeline: string,
  limit = 300,
): Promise<PipelineExecutionSummary[] | undefined> {
  const executions: PipelineExecutionSummary[] = [];
  let nextToken: string | undefined;
  try {
    do {
      const page = await client.send(
        new ListPipelineExecutionsCommand({
          pipelineName: pipeline,
          maxResults: 100,
          ...(nextToken ? { nextToken } : {}),
        }),
      );
      executions.push(...(page.pipelineExecutionSummaries ?? []));
      nextToken = page.nextToken;
    } while (nextToken && executions.length < limit);
  } catch (error) {
    if (isPipelineNotFound(error)) return undefined;
    throw error;
  }
  return executions.slice(0, limit);
}

export async function pipelineState(
  client: CodePipelineClient,
  pipeline: string,
): Promise<GetPipelineStateCommandOutput> {
  return client.send(new GetPipelineStateCommand({ name: pipeline }));
}

export async function actionExecutions(
  client: CodePipelineClient,
  pipeline: string,
  executionId: string,
): Promise<ActionExecutionDetail[]> {
  const details: ActionExecutionDetail[] = [];
  let nextToken: string | undefined;
  do {
    const page = await client.send(
      new ListActionExecutionsCommand({
        pipelineName: pipeline,
        filter: { pipelineExecutionId: executionId },
        maxResults: 100,
        ...(nextToken ? { nextToken } : {}),
      }),
    );
    details.push(...(page.actionExecutionDetails ?? []));
    nextToken = page.nextToken;
  } while (nextToken);
  return details;
}

export type StageStatus =
  | "succeeded"
  | "in-progress"
  | "awaiting-approval"
  /** Waiting to enter the stage, behind another execution (in SUPERSEDED mode, one at an approval). */
  | "queued"
  | "failed"
  | "stopped"
  | "superseded"
  | "cancelled"
  | "skipped"
  | "not-reached";

function fromStageExecution(status: string | undefined): StageStatus {
  switch (status) {
    case "Succeeded":
      return "succeeded";
    case "InProgress":
      return "in-progress";
    case "Failed":
      return "failed";
    case "Stopped":
    case "Stopping":
      return "stopped";
    case "Cancelled":
      return "cancelled";
    case "Skipped":
      return "skipped";
    default:
      return "not-reached";
  }
}

/** What a stage that an execution never reached shows, by the execution's own status. */
function unreached(executionStatus: string | undefined): StageStatus {
  switch (executionStatus) {
    case "Superseded":
      return "superseded";
    case "Stopped":
    case "Stopping":
      return "stopped";
    case "Cancelled":
      return "cancelled";
    default:
      return "not-reached";
  }
}

const isApproval = (action: ActionExecutionDetail): boolean =>
  action.input?.actionTypeId?.category === "Approval";

/**
 * The status of every stage for one execution, in pipeline order. The pipeline state answers
 * for stages whose latest execution is this one; the action executions answer for the others
 * (stages that a later execution has passed through since).
 */
export async function stageStatuses(
  client: CodePipelineClient,
  pipeline: string,
  execution: PipelineExecutionSummary,
  stages: readonly StageState[],
): Promise<Map<string, StageStatus>> {
  const result = new Map<string, StageStatus>();
  if (execution.status === "Succeeded") {
    for (const stage of stages) result.set(stage.stageName ?? "", "succeeded");
    return result;
  }
  const id = execution.pipelineExecutionId ?? "";
  const actions = latestAttempts(await actionExecutions(client, pipeline, id));

  for (const stage of stages) {
    const name = stage.stageName ?? "";
    const own = actions.filter((a) => a.stageName === name);
    const waiting = own.some((a) => a.status === "InProgress" && isApproval(a));

    if (stage.latestExecution?.pipelineExecutionId === id) {
      const status = fromStageExecution(stage.latestExecution.status);
      result.set(name, status === "in-progress" && waiting ? "awaiting-approval" : status);
      continue;
    }
    if (own.length === 0) {
      const inbound = [stage.inboundExecution, ...(stage.inboundExecutions ?? [])];
      const queued = inbound.some((e) => e?.pipelineExecutionId === id);
      result.set(name, queued ? "queued" : unreached(execution.status));
      continue;
    }
    if (own.some((a) => a.status === "Failed")) {
      result.set(name, "failed");
    } else if (waiting) {
      result.set(name, "awaiting-approval");
    } else if (own.some((a) => a.status === "InProgress")) {
      result.set(name, "in-progress");
    } else {
      const expected = (stage.actionStates ?? []).map((a) => a.actionName);
      const done = new Set(own.filter((a) => a.status === "Succeeded").map((a) => a.actionName));
      const allDone = expected.length > 0 ? expected.every((a) => done.has(a)) : own.length > 0;
      if (allDone && own.every((a) => a.status === "Succeeded")) result.set(name, "succeeded");
      else if (execution.status === "InProgress") result.set(name, "in-progress");
      else result.set(name, unreached(execution.status));
    }
  }
  return result;
}

/**
 * Which stage deploys each environment: the stage named after it (`staging`, `Staging`,
 * `deploy-staging`…), and the stages between the previous environment's stage and it (Build,
 * an approval stage), which explain why an environment isn't reached yet.
 */
export function environmentStages(
  stageNames: readonly string[],
  environments: readonly string[],
): Map<string, { stage: string | undefined; before: string[] }> {
  const matches = (stage: string, env: string): boolean => {
    const lower = stage.toLowerCase();
    if (lower.includes("approv")) return false;
    return lower === env.toLowerCase() || lower.split(/[^a-z0-9]+/).includes(env.toLowerCase());
  };
  const result = new Map<string, { stage: string | undefined; before: string[] }>();
  let from = 0;
  for (const env of environments) {
    const index = stageNames.findIndex((stage, i) => i >= from && matches(stage, env));
    if (index === -1) {
      result.set(env, { stage: undefined, before: [] });
      continue;
    }
    result.set(env, { stage: stageNames[index], before: stageNames.slice(from, index) });
    from = index + 1;
  }
  return result;
}
