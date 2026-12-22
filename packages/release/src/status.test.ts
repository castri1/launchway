import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type ActionExecutionDetail,
  CodePipelineClient,
  GetPipelineStateCommand,
  ListActionExecutionsCommand,
  ListPipelineExecutionsCommand,
  type PipelineExecutionSummary,
  PipelineNotFoundException,
  type StageState,
} from "@aws-sdk/client-codepipeline";
import type { DevopsAccount } from "@launchway/config";
import {
  type Events,
  EXPIRED,
  fakePrompter,
  fakeRunner,
  identity,
  type Reply,
} from "@launchway/platform-shared/testing";
import { mockClient } from "aws-sdk-client-mock";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  consoleUrl,
  environmentStages,
  isSignInError,
  latestAttempts,
  stageSucceeded,
} from "./codepipeline.ts";
import {
  releaseStatus,
  renderStatus,
  type StatusContext,
  statusCommand,
  statusUnits,
} from "./status.ts";
import { testDevops as configDevops } from "./test-fixtures.ts";

/** The devops account as it is before the accounts exist: example values only. */
const PLACEHOLDER_DEVOPS: DevopsAccount = {
  ...configDevops,
  account: "111111111111",
  budget: { monthlyUsd: 20, email: "aws-billing@example.com" },
  alertEmail: "aws-alerts@example.com",
};
const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const SHA = "1".repeat(40);
const LATER = "2".repeat(40);
const OLDER = `${"0".repeat(39)}9`;
const ENVS = ["staging", "prod"];
const STAGES = ["Source", "Build", "staging", "approve-prod", "prod"];
const ACTIONS: Record<string, string> = {
  Source: "Source",
  Build: "Build",
  staging: "Deploy",
  "approve-prod": "Approve",
  prod: "Deploy",
};

const cp = mockClient(CodePipelineClient);

const execution = (id: string, commit: string, status: string): PipelineExecutionSummary => ({
  pipelineExecutionId: id,
  status: status as PipelineExecutionSummary["status"],
  sourceRevisions: [{ actionName: "Source", revisionId: commit }],
});

/** The pipeline state: for each stage, the execution that last ran it and with what status. */
function state(latest: Record<string, [string, string]>): { stageStates: StageState[] } {
  return {
    stageStates: STAGES.map((stageName) => ({
      stageName,
      actionStates: [{ actionName: ACTIONS[stageName] }],
      ...(latest[stageName]
        ? {
            latestExecution: {
              pipelineExecutionId: latest[stageName][0],
              status: latest[stageName][1] as "Succeeded",
            },
          }
        : {}),
    })),
  };
}

/** One action execution per stage, with its status. */
function actions(id: string, statuses: Record<string, string>): ActionExecutionDetail[] {
  return Object.entries(statuses).map(([stageName, status]) => ({
    pipelineExecutionId: id,
    stageName,
    actionName: ACTIONS[stageName],
    status: status as "Succeeded",
    input: {
      actionTypeId: {
        category: stageName.startsWith("approve") ? "Approval" : "Build",
        owner: "AWS",
        provider: "x",
        version: "1",
      },
    },
  }));
}

function pipeline(
  name: string,
  executions: PipelineExecutionSummary[] | "missing",
  latest: Record<string, [string, string]> = {},
  details: Record<string, ActionExecutionDetail[]> = {},
): void {
  const list = cp.on(ListPipelineExecutionsCommand, { pipelineName: name });
  if (executions === "missing") {
    list.rejects(new PipelineNotFoundException({ message: "not found", $metadata: {} }));
    return;
  }
  list.resolves({ pipelineExecutionSummaries: executions });
  cp.on(GetPipelineStateCommand, { name }).resolves(state(latest));
  for (const [id, list2] of Object.entries(details)) {
    cp.on(ListActionExecutionsCommand, {
      pipelineName: name,
      filter: { pipelineExecutionId: id },
    }).resolves({ actionExecutionDetails: list2 });
  }
}

/** git: LATER includes SHA; OLDER doesn't. */
function gitReply(line: string): Reply {
  if (line === `git merge-base --is-ancestor ${SHA} ${LATER}`) return { status: 0 };
  if (line.startsWith("git merge-base --is-ancestor")) return { status: 1 };
  const ref = /^git rev-parse --verify --quiet (\S+)\^\{commit\}$/.exec(line)?.[1];
  if (ref !== undefined) return ref === "HEAD" || ref === SHA ? { stdout: SHA } : { status: 1 };
  return undefined;
}

function gitRunner(events: Events = []) {
  return fakeRunner(events, gitReply);
}

function deps(units: string[], affected: string[] | "unknown" = []) {
  return {
    client: new CodePipelineClient({ region: "us-east-1" }),
    runner: gitRunner(),
    repoRoot: "/repo",
    units,
    environments: ENVS,
    affectedUnits: async () => (affected === "unknown" ? undefined : new Set(affected)),
  };
}

beforeEach(() => {
  cp.reset();
});

describe("releaseStatus", () => {
  it("shows each unit's environments and the furthest environment every pipeline has reached", async () => {
    // Waiting for approval before prod.
    pipeline(
      "invoice-worker-infra",
      [execution("e1", SHA, "InProgress"), execution("e0", OLDER, "Succeeded")],
      {
        Source: ["e1", "Succeeded"],
        Build: ["e1", "Succeeded"],
        staging: ["e1", "Succeeded"],
        "approve-prod": ["e1", "InProgress"],
        prod: ["e0", "Succeeded"],
      },
      {
        e1: actions("e1", {
          Source: "Succeeded",
          Build: "Succeeded",
          staging: "Succeeded",
          "approve-prod": "InProgress",
        }),
      },
    );
    // Done everywhere.
    pipeline("orders-api-infra", [execution("e2", SHA, "Succeeded")]);
    // No execution for this commit, but a later one that includes it went everywhere.
    pipeline("orders-infra", [execution("l1", LATER, "Succeeded")]);
    // Only an older commit: not affected.
    pipeline("platform-pipelines", [execution("p0", OLDER, "Succeeded")]);

    const status = await releaseStatus(
      deps(
        ["invoice-worker-infra", "orders-api-infra", "orders-infra", "platform-pipelines"],
        ["invoice-worker-infra", "orders-api-infra"],
      ),
      SHA,
    );

    expect(status.reached).toBe("staging");
    expect(
      status.rows.map((r) => [r.unit, r.state, r.cells.staging?.status, r.cells.prod?.status]),
    ).toEqual([
      ["invoice-worker-infra", "tracked", "succeeded", "awaiting-approval"],
      ["orders-api-infra", "tracked", "succeeded", "succeeded"],
      ["orders-infra", "tracked", "succeeded", "succeeded"],
      ["platform-pipelines", "not-affected", "not-reached", "not-reached"],
    ]);
    expect(status.rows[2]?.cells.prod?.via).toBe(LATER);

    const text = renderStatus(status);
    expect(text).toBe(
      [
        `Release status of ${SHA}`,
        "",
        "unit                  staging                prod                   note",
        "invoice-worker-infra  succeeded              awaiting approval      execution e1 (InProgress)",
        "orders-api-infra      succeeded              succeeded              execution e2 (Succeeded)",
        "orders-infra          succeeded via 2222222  succeeded via 2222222  only through a later commit",
        "platform-pipelines    -                      -                      not affected by this commit",
        "",
        "Every pipeline started for 1111111 has reached staging, so the flag can be turned on there. Not yet in prod: invoice-worker-infra (awaiting approval).",
      ].join("\n"),
    );
  });

  it("a superseded execution still counts an environment reached through a later commit", async () => {
    pipeline(
      "orders-api-infra",
      [execution("l1", LATER, "InProgress"), execution("e1", SHA, "Superseded")],
      {
        // The later execution has since passed through every stage up to prod.
        Source: ["l1", "Succeeded"],
        Build: ["l1", "Succeeded"],
        staging: ["l1", "Succeeded"],
        "approve-prod": ["l1", "Succeeded"],
        prod: ["l1", "InProgress"],
      },
      {
        e1: actions("e1", { Source: "Succeeded", Build: "Succeeded", staging: "Succeeded" }),
        l1: actions("l1", {
          Source: "Succeeded",
          Build: "Succeeded",
          staging: "Succeeded",
          "approve-prod": "Succeeded",
          prod: "InProgress",
        }),
      },
    );
    const status = await releaseStatus(deps(["orders-api-infra"]), SHA);
    const row = status.rows[0];
    // staging: from the exact execution's own action executions.
    expect(row?.cells.staging).toEqual({ status: "succeeded" });
    // prod: the exact execution was superseded; the later one is deploying.
    expect(row?.cells.prod).toEqual({ status: "superseded" });
    expect(status.reached).toBe("staging");
    expect(status.verdict).toContain("Not yet in prod: orders-api-infra (superseded)");
  });

  it("tells a run waiting for approval from one queued behind it", async () => {
    pipeline(
      "orders-api-infra",
      [execution("new", LATER, "InProgress"), execution("old", SHA, "InProgress")],
      {
        Source: ["new", "Succeeded"],
        Build: ["new", "Succeeded"],
        staging: ["new", "Succeeded"],
        "approve-prod": ["old", "InProgress"],
      },
      {
        old: actions("old", {
          Source: "Succeeded",
          Build: "Succeeded",
          staging: "Succeeded",
          "approve-prod": "InProgress",
        }),
        new: actions("new", { Source: "Succeeded", Build: "Succeeded", staging: "Succeeded" }),
      },
    );
    // The newer run waits to enter the approval stage.
    cp.on(GetPipelineStateCommand, { name: "orders-api-infra" }).resolves({
      stageStates: state({
        Source: ["new", "Succeeded"],
        Build: ["new", "Succeeded"],
        staging: ["new", "Succeeded"],
        "approve-prod": ["old", "InProgress"],
      }).stageStates.map((stage) =>
        stage.stageName === "approve-prod"
          ? { ...stage, inboundExecution: { pipelineExecutionId: "new", status: "InProgress" } }
          : stage,
      ),
    });
    const forOld = await releaseStatus(deps(["orders-api-infra"]), SHA);
    expect(forOld.rows[0]?.cells.prod).toEqual({
      status: "awaiting-approval",
      stage: "approve-prod",
    });
    const forNew = await releaseStatus(
      { ...deps(["orders-api-infra"]), runner: fakeRunner([], () => ({ status: 1 })) },
      LATER,
    );
    expect(forNew.rows[0]?.cells.prod).toEqual({ status: "queued", stage: "approve-prod" });
    expect(renderStatus(forNew)).toContain("queued behind approve-prod");
  });

  it("with the approval inside the environment's stage (Prepare, Approve, Deploy), still tells waiting from queued", async () => {
    const detail = (
      id: string,
      stageName: string,
      actionName: string,
      status: string,
    ): ActionExecutionDetail => ({
      pipelineExecutionId: id,
      stageName,
      actionName,
      status: status as "Succeeded",
      input: {
        actionTypeId: {
          category: actionName === "Approve" ? "Approval" : "Build",
          owner: "AWS",
          provider: "x",
          version: "1",
        },
      },
    });
    cp.on(ListPipelineExecutionsCommand, { pipelineName: "orders-api-infra" }).resolves({
      pipelineExecutionSummaries: [
        execution("new", LATER, "InProgress"),
        execution("old", SHA, "InProgress"),
      ],
    });
    cp.on(GetPipelineStateCommand, { name: "orders-api-infra" }).resolves({
      stageStates: [
        {
          stageName: "Source",
          actionStates: [{ actionName: "Source" }],
          latestExecution: { pipelineExecutionId: "new", status: "Succeeded" },
        },
        {
          stageName: "Build",
          actionStates: [{ actionName: "Build" }],
          latestExecution: { pipelineExecutionId: "new", status: "Succeeded" },
        },
        {
          stageName: "staging",
          actionStates: [{ actionName: "Deploy" }],
          latestExecution: { pipelineExecutionId: "new", status: "Succeeded" },
        },
        {
          stageName: "prod",
          actionStates: [
            { actionName: "Prepare" },
            { actionName: "Approve" },
            { actionName: "Deploy" },
          ],
          latestExecution: { pipelineExecutionId: "old", status: "InProgress" },
          inboundExecution: { pipelineExecutionId: "new", status: "InProgress" },
        },
      ],
    });
    cp.on(ListActionExecutionsCommand, {
      pipelineName: "orders-api-infra",
      filter: { pipelineExecutionId: "old" },
    }).resolves({
      actionExecutionDetails: [
        detail("old", "Source", "Source", "Succeeded"),
        detail("old", "Build", "Build", "Succeeded"),
        detail("old", "staging", "Deploy", "Succeeded"),
        detail("old", "prod", "Prepare", "Succeeded"),
        detail("old", "prod", "Approve", "InProgress"),
      ],
    });
    cp.on(ListActionExecutionsCommand, {
      pipelineName: "orders-api-infra",
      filter: { pipelineExecutionId: "new" },
    }).resolves({
      actionExecutionDetails: [
        detail("new", "Source", "Source", "Succeeded"),
        detail("new", "Build", "Build", "Succeeded"),
        detail("new", "staging", "Deploy", "Succeeded"),
      ],
    });
    const forOld = await releaseStatus(deps(["orders-api-infra"]), SHA);
    expect(forOld.rows[0]?.cells).toEqual({
      staging: { status: "succeeded" },
      prod: { status: "awaiting-approval" },
    });
    expect(renderStatus(forOld)).toMatch(/orders-api-infra\s+succeeded\s+awaiting approval/);
    const forNew = await releaseStatus(
      { ...deps(["orders-api-infra"]), runner: fakeRunner([], () => ({ status: 1 })) },
      LATER,
    );
    expect(forNew.rows[0]?.cells.prod).toEqual({ status: "queued" });
    expect(forNew.reached).toBe("staging");
  });

  it("a failed build blocks every environment and says where it failed", async () => {
    pipeline(
      "orders-api-infra",
      [execution("e1", SHA, "Failed")],
      { Source: ["e1", "Succeeded"], Build: ["e1", "Failed"] },
      { e1: actions("e1", { Source: "Succeeded", Build: "Failed" }) },
    );
    const status = await releaseStatus(deps(["orders-api-infra"]), SHA);
    expect(status.rows[0]?.cells.staging).toEqual({ status: "failed", stage: "Build" });
    expect(status.reached).toBeNull();
    expect(status.verdict).toBe(
      "Not every pipeline started for 1111111 has reached staging yet: orders-api-infra (failed (Build)). Keep the flag off everywhere.",
    );
  });

  it("a pipeline that doesn't exist yet: blocks the verdict when the commit affects it", async () => {
    pipeline("orders-api-infra", [execution("e2", SHA, "Succeeded")]);
    pipeline("new-infra", "missing");
    const status = await releaseStatus(
      deps(["new-infra", "orders-api-infra"], ["new-infra", "orders-api-infra"]),
      SHA,
    );
    expect(status.rows[0]).toMatchObject({
      unit: "new-infra",
      state: "no-pipeline",
      affected: true,
    });
    expect(status.reached).toBeNull();
    expect(status.verdict).toContain("new-infra (no pipeline yet)");
    expect(renderStatus(status)).toContain(
      "new-infra         -          -          no pipeline yet: the pipelines app must be deployed",
    );
  });

  it("a pipeline that doesn't exist and isn't affected doesn't block", async () => {
    pipeline("orders-api-infra", [execution("e2", SHA, "Succeeded")]);
    pipeline("new-infra", "missing");
    const status = await releaseStatus(
      deps(["new-infra", "orders-api-infra"], ["orders-api-infra"]),
      SHA,
    );
    expect(status.reached).toBe("prod");
    expect(status.verdict).toBe(
      "Every pipeline started for 1111111 has reached prod: the flag can be turned on in every environment.",
    );
  });

  it("an affected unit with no execution yet is 'not started' and blocks", async () => {
    pipeline("orders-api-infra", [execution("e0", OLDER, "Succeeded")]);
    const status = await releaseStatus(deps(["orders-api-infra"], ["orders-api-infra"]), SHA);
    expect(status.rows[0]?.state).toBe("not-started");
    expect(status.verdict).toContain("orders-api-infra (no execution includes this commit)");
  });

  it("when what the commit affected can't be worked out, a unit without execution is 'not started'", async () => {
    pipeline("orders-api-infra", [execution("e0", OLDER, "Succeeded")]);
    const status = await releaseStatus(deps(["orders-api-infra"], "unknown"), SHA);
    expect(status.rows[0]?.state).toBe("not-started");
  });

  it("a commit that affected nothing has nothing to wait for", async () => {
    pipeline("orders-api-infra", [execution("e0", OLDER, "Succeeded")]);
    const status = await releaseStatus(deps(["orders-api-infra"], []), SHA);
    expect(status.reached).toBeNull();
    expect(status.verdict).toBe(
      "No pipeline was started for 1111111: it affected no deploy unit, so there is nothing to wait for.",
    );
  });

  it("only reads: it never starts, stops or approves anything", async () => {
    pipeline(
      "orders-api-infra",
      [execution("e2", SHA, "InProgress")],
      { staging: ["e2", "InProgress"] },
      {
        e2: actions("e2", { Source: "Succeeded", Build: "Succeeded", staging: "InProgress" }),
      },
    );
    await releaseStatus(deps(["orders-api-infra"]), SHA);
    const names = cp.calls().map((call) => call.args[0].constructor.name);
    expect(new Set(names)).toEqual(
      new Set([
        "ListPipelineExecutionsCommand",
        "GetPipelineStateCommand",
        "ListActionExecutionsCommand",
      ]),
    );
  });
});

describe("statusCommand", () => {
  const REAL: DevopsAccount = {
    ...configDevops,
    account: "123456789012",
    budget: { monthlyUsd: 20, email: "billing@company.test" },
    alertEmail: "alerts@company.test",
  };

  function context(
    reply: (line: string) => Reply,
    devopsAccount: DevopsAccount = REAL,
  ): { ctx: StatusContext; events: Events } {
    const events: Events = [];
    const dir = mkdtempSync(path.join(tmpdir(), "release-status-"));
    temps.push(dir);
    const configPath = path.join(dir, "config");
    writeFileSync(
      configPath,
      `[profile devops-admin]\nsso_session = company\nsso_account_id = ${devopsAccount.account}\nsso_role_name = AdministratorAccess\n`,
    );
    const runner = fakeRunner(events, (line) =>
      line.startsWith("git ") ? gitReply(line) : reply(line),
    );
    return {
      events,
      ctx: {
        runner,
        prompter: fakePrompter(events),
        repoRoot: "/repo",
        devops: devopsAccount,
        environments: ENVS,
        units: ["orders-api-infra"],
        configPath,
        choicesPath: path.join(dir, "profiles.local.json"),
        makeClient: (region) => new CodePipelineClient({ region }),
        affectedUnits: async () => new Set(["orders-api-infra"]),
        log: (line) => events.push(`log: ${line}`),
      },
    };
  }

  it("refuses with a clear message while the devops account is a placeholder", async () => {
    const { ctx } = context(() => undefined, PLACEHOLDER_DEVOPS);
    await expect(statusCommand({}, ctx)).rejects.toThrow(
      /devops account in platform\/config\/environments.ts is still a placeholder[\s\S]*111111111111/,
    );
    expect(cp.calls()).toHaveLength(0);
  });

  it("an expired SSO sign-in says to run aws sso login with the profile", async () => {
    const { ctx } = context((line) => (line.startsWith("aws sts") ? EXPIRED : undefined));
    await expect(statusCommand({}, ctx)).rejects.toThrow(
      "the AWS sign-in for profile devops-admin has expired or is missing. Fix: run `aws sso login --profile devops-admin`, then run this again.",
    );
  });

  it("a sign-in that expires during the run gives the same advice", async () => {
    const { ctx } = context((line) =>
      line.startsWith("aws sts") ? identity(REAL.account) : undefined,
    );
    const expired = new Error(
      "The SSO session associated with this profile has expired or is otherwise invalid.",
    );
    expired.name = "CredentialsProviderError";
    cp.on(ListPipelineExecutionsCommand).rejects(expired);
    await expect(statusCommand({}, ctx)).rejects.toThrow(/aws sso login --profile devops-admin/);
  });

  it("refuses a profile for another account", async () => {
    const { ctx } = context((line) =>
      line.startsWith("aws sts") ? identity("999999999999") : undefined,
    );
    await expect(statusCommand({ profile: "other" }, ctx)).rejects.toThrow(
      /profile other signs in to account 999999999999, not the devops account 123456789012/,
    );
  });

  it("prints the table, or JSON with --json", async () => {
    const { ctx, events } = context((line) =>
      line.startsWith("aws sts") ? identity(REAL.account) : undefined,
    );
    pipeline("orders-api-infra", [execution("e2", SHA, "Succeeded")]);
    expect(await statusCommand({}, ctx)).toContain(
      "Every pipeline started for 1111111 has reached prod",
    );
    const json = JSON.parse(await statusCommand({ json: true, ref: SHA }, ctx)) as {
      reached: string;
    };
    expect(json.reached).toBe("prod");
    expect(events).toContain("log: Using profile devops-admin for devops (123456789012).");
  });

  it("an unknown commit says to fetch", async () => {
    const { ctx } = context(() => undefined);
    await expect(statusCommand({ ref: "deadbeef" }, ctx)).rejects.toThrow(
      "deadbeef is not a commit in this clone. Fix: run `git fetch`, or check the SHA.",
    );
  });
});

describe("statusUnits", () => {
  it("leaves out the pipelines app's own pipeline, which deploys only to devops", () => {
    expect(
      statusUnits([
        {
          name: "orders-infra",
          root: "domains/orders/infra",
          kind: "domain-infra",
          domain: "orders",
        },
        { name: "platform-pipelines", root: "platform/pipelines", kind: "pipelines" },
        { name: "backoffice", root: "sites/backoffice", kind: "site" },
      ]),
    ).toEqual(["orders-infra", "backoffice"]);
  });
});

describe("helpers", () => {
  it("environmentStages maps each environment to its stage and what comes before it", () => {
    expect(Object.fromEntries(environmentStages(STAGES, ENVS))).toEqual({
      staging: { stage: "staging", before: ["Source", "Build"] },
      prod: { stage: "prod", before: ["approve-prod"] },
    });
    expect(
      environmentStages(["Source", "Deploy-Staging"], ["staging", "prod"]).get("prod"),
    ).toEqual({
      stage: undefined,
      before: [],
    });
  });

  it("isSignInError recognises expired or missing credentials only", () => {
    const e = (name: string, message: string) => Object.assign(new Error(message), { name });
    expect(isSignInError(e("CredentialsProviderError", "Could not load credentials"))).toBe(true);
    expect(
      isSignInError(e("Error", "Token is expired. To refresh this SSO session run aws sso login")),
    ).toBe(true);
    expect(isSignInError(e("AccessDeniedException", "not authorized to perform"))).toBe(false);
  });

  it("consoleUrl links to an execution", () => {
    expect(consoleUrl("us-east-1", "orders-api-infra", "abc")).toBe(
      "https://us-east-1.console.aws.amazon.com/codesuite/codepipeline/pipelines/orders-api-infra/executions/abc/timeline?region=us-east-1",
    );
  });
});

describe("retried stages count by each action's latest attempt", () => {
  const at = (
    id: string,
    stageName: string,
    actionName: string,
    status: string,
    start: number,
  ): ActionExecutionDetail => ({
    pipelineExecutionId: id,
    stageName,
    actionName,
    status: status as "Succeeded",
    startTime: new Date(start),
    input: {
      actionTypeId: {
        category: actionName === "Approve" ? "Approval" : "Build",
        owner: "AWS",
        provider: "x",
        version: "1",
      },
    },
  });
  // staging: Prepare, Approve rejected, retried: Approve approved, then Deploy.
  const rejectedThenApproved = [
    at("old", "Source", "Source", "Succeeded", 1),
    at("old", "Build", "Build", "Succeeded", 2),
    at("old", "staging", "Prepare", "Succeeded", 3),
    at("old", "staging", "Approve", "Failed", 4),
    at("old", "staging", "Approve", "Succeeded", 5),
    at("old", "staging", "Deploy", "Succeeded", 6),
    at("old", "prod", "Prepare", "Succeeded", 7),
    at("old", "prod", "Approve", "InProgress", 8),
  ];

  it("keeps the attempt that started last for each action", () => {
    const latest = latestAttempts(rejectedThenApproved);
    expect(latest.filter((a) => a.stageName === "staging").map((a) => a.status)).toEqual([
      "Succeeded",
      "Succeeded",
      "Succeeded",
    ]);
    expect(
      latestAttempts([
        at("x", "prod", "Deploy", "Succeeded", 1),
        at("x", "prod", "Deploy", "Failed", 2),
      ]).map((a) => a.status),
    ).toEqual(["Failed"]);
  });

  it("stageSucceeded: rejected, retried, approved and deployed counts as succeeded", async () => {
    cp.on(ListActionExecutionsCommand, {
      pipelineName: "orders-api-infra",
      filter: { pipelineExecutionId: "old" },
    }).resolves({ actionExecutionDetails: rejectedThenApproved });
    const client = new CodePipelineClient({ region: "us-east-1" });
    expect(await stageSucceeded(client, "orders-api-infra", "old", "staging")).toBe(true);
    expect(await stageSucceeded(client, "orders-api-infra", "old", "prod")).toBe(false);
  });

  it("release:status doesn't show a stage that was rejected then approved on retry as failed", async () => {
    cp.on(ListPipelineExecutionsCommand, { pipelineName: "orders-api-infra" }).resolves({
      pipelineExecutionSummaries: [
        execution("new", LATER, "InProgress"),
        execution("old", SHA, "InProgress"),
      ],
    });
    const stage = (stageName: string, actions: string[], id: string, status: string) => ({
      stageName,
      actionStates: actions.map((actionName) => ({ actionName })),
      latestExecution: { pipelineExecutionId: id, status: status as "Succeeded" },
    });
    cp.on(GetPipelineStateCommand, { name: "orders-api-infra" }).resolves({
      stageStates: [
        stage("Source", ["Source"], "new", "Succeeded"),
        stage("Build", ["Build"], "new", "Succeeded"),
        // A newer run is in staging now: the old run's staging status comes from its actions.
        stage("staging", ["Prepare", "Approve", "Deploy"], "new", "InProgress"),
        stage("prod", ["Prepare", "Approve", "Deploy"], "old", "InProgress"),
      ],
    });
    cp.on(ListActionExecutionsCommand, {
      pipelineName: "orders-api-infra",
      filter: { pipelineExecutionId: "old" },
    }).resolves({ actionExecutionDetails: rejectedThenApproved });
    cp.on(ListActionExecutionsCommand, {
      pipelineName: "orders-api-infra",
      filter: { pipelineExecutionId: "new" },
    }).resolves({
      actionExecutionDetails: [
        at("new", "Source", "Source", "Succeeded", 10),
        at("new", "Build", "Build", "Succeeded", 11),
        at("new", "staging", "Prepare", "InProgress", 12),
      ],
    });
    const status = await releaseStatus(deps(["orders-api-infra"]), SHA);
    expect(status.rows[0]?.cells).toEqual({
      staging: { status: "succeeded" },
      prod: { status: "awaiting-approval" },
    });
  });
});
