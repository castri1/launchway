import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import {
  type ActionExecutionDetail,
  CodePipelineClient,
  GetPipelineStateCommand,
  ListActionExecutionsCommand,
  ListPipelineExecutionsCommand,
  PipelineNotFoundException,
  PutApprovalResultCommand,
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
  type ApproveContext,
  type ApproveOptions,
  approvalSummary,
  approveCommand,
  type EnvironmentTarget,
  findWaiting,
  HELP,
  renderApprovals,
  type WaitingApproval,
} from "./approve.ts";
import { type ChangeSummary, decodeSummary, type StackSummary } from "./change-summary.ts";
import { testDevops as configDevops } from "./test-fixtures.ts";

const DEVOPS: DevopsAccount = {
  ...configDevops,
  account: "123456789012",
  region: "us-east-1",
  budget: { monthlyUsd: 20, email: "billing@company.test" },
  alertEmail: "alerts@company.test",
};
const ARN = `arn:aws:sts::${DEVOPS.account}:assumed-role/AdministratorAccess/person`;
const SHA = "1".repeat(40);
const OTHER = "2".repeat(40);
const E1 = "11111111-1111-4111-8111-111111111111";
const E2 = "22222222-2222-4222-8222-222222222222";
const E3 = "33333333-3333-4333-8333-333333333333";
const TOKEN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const STAGING: EnvironmentTarget = {
  name: "staging",
  account: "333333333333",
  region: "us-east-1",
};
const PROD: EnvironmentTarget = { name: "prod", account: "444444444444", region: "us-east-1" };
const ENVIRONMENTS = [STAGING, PROD];

const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const cp = mockClient(CodePipelineClient);
const notFound = () => new PipelineNotFoundException({ message: "not found", $metadata: {} });
beforeEach(() => {
  cp.reset();
  // A pipeline a test doesn't set up doesn't exist.
  cp.on(GetPipelineStateCommand).rejects(notFound());
});

/** The change set name Prepare's build 3 gives this run. */
const nameOf = (executionId: string) => `launchway-${executionId}-3`;

/** A change set ID (ARN), by default in prod's account and region. */
const idOf = (changeSet: string, salt = "a", account = "444444444444", region = "us-east-1") =>
  `arn:aws:cloudformation:${region}:${account}:changeSet/${changeSet}/00000000-0000-4000-8000-00000000000${salt}`;

function stack(overrides: Partial<StackSummary> = {}): StackSummary {
  return {
    stack: "orders-api-prod",
    stackName: "orders-api-prod",
    // Replaced by summary() with an ID of its change set.
    changeSetId: "",
    status: "changes",
    counts: { Add: 1, Modify: 2, Remove: 1 },
    replacements: 1,
    removals: 1,
    changes: [
      { action: "Add", logicalId: "Queue", type: "AWS::SQS::Queue" },
      { action: "Modify", logicalId: "Fn", type: "AWS::Lambda::Function", replacement: "False" },
      {
        action: "Modify",
        logicalId: "Table",
        type: "AWS::DynamoDB::Table",
        replacement: "True",
      },
      { action: "Remove", logicalId: "Old", type: "AWS::SNS::Topic", policyAction: "Delete" },
    ],
    omitted: 0,
    ...overrides,
  };
}

function summary(
  executionId: string,
  stacks: StackSummary[] = [stack()],
  overrides: Partial<ChangeSummary> = {},
): ChangeSummary {
  const changeSet = overrides.changeSet ?? nameOf(executionId);
  return {
    version: 2,
    unit: "orders-api-infra",
    commit: SHA,
    environment: "prod",
    account: PROD.account,
    region: PROD.region,
    changeSet,
    preparedAt: "2026-12-21T10:00:00.000Z",
    stacks: stacks.map((s) => ({
      ...s,
      changeSetId:
        s.changeSetId ||
        idOf(changeSet, "a", overrides.account ?? PROD.account, overrides.region ?? PROD.region),
    })),
    ...overrides,
  };
}

/** The summary billing-api-infra's Prepare leaves. */
const billing = (executionId: string, commit = SHA) =>
  summary(executionId, undefined, { unit: "billing-api-infra", commit });

const encode = (s: unknown) => gzipSync(Buffer.from(JSON.stringify(s))).toString("base64");

/** A stage holding Prepare, Approve and Deploy, with the approval waiting (or not). */
function approvalStage(name: string, executionId: string, waiting = true): StageState {
  return {
    stageName: name,
    latestExecution: { pipelineExecutionId: executionId, status: "InProgress" },
    actionStates: [
      { actionName: "Prepare", latestExecution: { status: "Succeeded" } },
      {
        actionName: "Approve",
        latestExecution: waiting ? { status: "InProgress", token: TOKEN } : { status: "Succeeded" },
      },
      { actionName: "Deploy" },
    ],
  };
}

function prepareDetail(
  stage: string,
  executionId: string,
  variables: Record<string, string> | undefined,
  start = 100,
  status: ActionExecutionDetail["status"] = "Succeeded",
): ActionExecutionDetail {
  return {
    pipelineExecutionId: executionId,
    stageName: stage,
    actionName: "Prepare",
    status,
    startTime: new Date(start),
    ...(variables !== undefined ? { output: { outputVariables: variables } } : {}),
  };
}

function approveDetail(stage: string, executionId: string, start = 200): ActionExecutionDetail {
  return {
    pipelineExecutionId: executionId,
    stageName: stage,
    actionName: "Approve",
    status: "InProgress",
    startTime: new Date(start),
  };
}

function variables(executionId: string, s: ChangeSummary = summary(executionId)) {
  return {
    CHANGE_SET: s.changeSet,
    CHANGE_SET_IDS: s.stacks.map((st) => `${st.stackName}=${st.changeSetId}`).join(" "),
    CHANGE_TOTALS: "1 to add, 2 to modify (1 replacement), 1 to remove",
    CHANGE_SUMMARY: encode(s),
  };
}

interface Fixture {
  readonly stages: StageState[];
  readonly executions?: { id: string; commit: string }[];
  readonly details?: Record<string, ActionExecutionDetail[]>;
}

/** Mocks one pipeline: its state, executions and action executions. */
function pipeline(name: string, fixture: Fixture | "missing"): void {
  if (fixture === "missing") {
    cp.on(GetPipelineStateCommand, { name }).rejects(notFound());
    return;
  }
  cp.on(GetPipelineStateCommand, { name }).resolves({ stageStates: fixture.stages });
  cp.on(ListPipelineExecutionsCommand, { pipelineName: name }).resolves({
    pipelineExecutionSummaries: (fixture.executions ?? []).map((e) => ({
      pipelineExecutionId: e.id,
      status: "InProgress",
      sourceRevisions: [{ actionName: "Source", revisionId: e.commit }],
    })),
  });
  for (const [id, details] of Object.entries(fixture.details ?? {})) {
    cp.on(ListActionExecutionsCommand, {
      pipelineName: name,
      filter: { pipelineExecutionId: id },
    }).resolves({ actionExecutionDetails: details });
  }
}

/** orders-api-infra waits in prod for SHA, with a prepared summary. */
function ordersWaiting(stageName = "prod", executionId = E1, commit = SHA): void {
  pipeline("orders-api-infra", {
    stages: [
      { stageName: "Source" },
      {
        stageName: "staging",
        latestExecution: { pipelineExecutionId: executionId, status: "Succeeded" },
      },
      approvalStage(stageName, executionId),
    ],
    executions: [{ id: executionId, commit }],
    details: {
      [executionId]: [
        prepareDetail(stageName, executionId, variables(executionId)),
        approveDetail(stageName, executionId),
      ],
    },
  });
}

function context(
  reply: (line: string) => Reply = (line) =>
    line.startsWith("aws sts") ? identity(DEVOPS.account) : undefined,
  overrides: Partial<ApproveContext> & { confirm?: boolean; choose?: string } = {},
): { ctx: ApproveContext; events: Events; logs: string[] } {
  const events: Events = [];
  const logs: string[] = [];
  const dir = mkdtempSync(path.join(tmpdir(), "release-approve-"));
  temps.push(dir);
  const configPath = path.join(dir, "config");
  writeFileSync(
    configPath,
    `[profile devops-admin]\nsso_session = company\nsso_account_id = ${DEVOPS.account}\nsso_role_name = AdministratorAccess\n`,
  );
  const runner = fakeRunner(events, (line) => {
    const ref = /^git rev-parse --verify --quiet (\S+)\^\{commit\}$/.exec(line)?.[1];
    if (ref !== undefined) return ref === "HEAD" ? { stdout: SHA } : { status: 1 };
    return reply(line);
  });
  const { confirm, choose, ...rest } = overrides;
  return {
    events,
    logs,
    ctx: {
      runner,
      prompter: fakePrompter(events, {
        ...(confirm !== undefined ? { confirm } : {}),
        ...(choose !== undefined ? { choose } : {}),
      }),
      interactive: true,
      repoRoot: "/repo",
      devops: DEVOPS,
      units: ["orders-api-infra", "billing-api-infra"],
      environments: ENVIRONMENTS,
      configPath,
      choicesPath: path.join(dir, "profiles.local.json"),
      makeClient: (region) => new CodePipelineClient({ region }),
      log: (line) => logs.push(line),
      ...rest,
    },
  };
}

const run = (options: ApproveOptions, ctx: ApproveContext) => approveCommand(options, ctx);
const approvals = () => cp.commandCalls(PutApprovalResultCommand).map((c) => c.args[0].input);

describe("findWaiting", () => {
  it("finds a pipeline waiting at an approval, with its commit and prepared changes", async () => {
    ordersWaiting();
    pipeline("billing-api-infra", "missing");
    const waiting = await findWaiting(
      new CodePipelineClient({ region: "us-east-1" }),
      ["orders-api-infra", "billing-api-infra"],
      ENVIRONMENTS,
    );
    expect(waiting).toEqual([
      {
        pipeline: "orders-api-infra",
        environment: "prod",
        action: "Approve",
        token: TOKEN,
        executionId: E1,
        commit: SHA,
        summary: summary(E1),
      },
    ]);
  });

  it("ignores pipelines with no approval waiting", async () => {
    pipeline("orders-api-infra", {
      stages: [
        approvalStage("prod", E1, false),
        {
          stageName: "staging",
          actionStates: [{ actionName: "Deploy", latestExecution: { status: "InProgress" } }],
        },
      ],
    });
    expect(
      await findWaiting(new CodePipelineClient({}), ["orders-api-infra"], ENVIRONMENTS),
    ).toEqual([]);
  });

  it("reads the Prepare that ran before this approval, not one from a later retry or a failed one", async () => {
    const newer = summary(E1, [stack({ stackName: "newer" })]);
    pipeline("orders-api-infra", {
      stages: [approvalStage("prod", E1)],
      executions: [{ id: E1, commit: SHA }],
      details: {
        [E1]: [
          prepareDetail(
            "prod",
            E1,
            variables(E1, summary(E1, [stack({ stackName: "older" })])),
            10,
          ),
          prepareDetail("prod", E1, variables(E1, newer), 100),
          prepareDetail(
            "prod",
            E1,
            variables(E1, summary(E1, [stack({ stackName: "failed" })])),
            150,
            "Failed",
          ),
          approveDetail("prod", E1, 200),
          prepareDetail(
            "prod",
            E1,
            variables(E1, summary(E1, [stack({ stackName: "after" })])),
            300,
          ),
        ],
      },
    });
    const [waiting] = await findWaiting(
      new CodePipelineClient({}),
      ["orders-api-infra"],
      ENVIRONMENTS,
    );
    expect(waiting?.summary?.stacks.map((s) => s.stackName)).toEqual(["newer"]);
  });

  it("says why it can't show the changes: no Prepare, another run's change set, an unknown format", async () => {
    const cases: [ActionExecutionDetail[], RegExp][] = [
      [[approveDetail("prod", E1)], /no Prepare action succeeded/],
      [
        [prepareDetail("prod", E1, variables(E2)), approveDetail("prod", E1)],
        /launchway-2222.*-3, not one of this run \(launchway-1111.*-<build number>\)/,
      ],
      [
        // The name variable and the summary disagree.
        [
          prepareDetail("prod", E1, { ...variables(E1), CHANGE_SET: `launchway-${E1}-4` }),
          approveDetail("prod", E1),
        ],
        /not one of this run/,
      ],
      [
        // Deploy would execute other change sets than the summary describes.
        [
          prepareDetail("prod", E1, {
            ...variables(E1),
            CHANGE_SET_IDS: `orders-api-prod=${idOf(nameOf(E1), "b")}`,
          }),
          approveDetail("prod", E1),
        ],
        /CHANGE_SET_IDS variable, which the Deploy action executes from, doesn't list the change sets the summary describes/,
      ],
      [
        // An ID of another account.
        [
          prepareDetail(
            "prod",
            E1,
            variables(
              E1,
              summary(E1, [
                stack({
                  changeSetId: idOf(nameOf(E1)).replace("444444444444", "555555555555"),
                }),
              ]),
            ),
          ),
          approveDetail("prod", E1),
        ],
        /malformed change set ID, or one of another change set, account or region/,
      ],
      [
        [
          prepareDetail("prod", E1, { ...variables(E1), CHANGE_SUMMARY: encode({ version: 1 }) }),
          approveDetail("prod", E1),
        ],
        /format version 1.*git pull/,
      ],
      [
        [prepareDetail("prod", E1, { CHANGE_SET: nameOf(E1) }), approveDetail("prod", E1)],
        /no CHANGE_SUMMARY/,
      ],
    ];
    for (const [details, problem] of cases) {
      cp.reset();
      pipeline("orders-api-infra", {
        stages: [approvalStage("prod", E1)],
        executions: [{ id: E1, commit: SHA }],
        details: { [E1]: details },
      });
      const [waiting] = await findWaiting(
        new CodePipelineClient({}),
        ["orders-api-infra"],
        ENVIRONMENTS,
      );
      expect(waiting?.summary).toBeUndefined();
      expect(waiting?.problem).toMatch(problem);
    }
  });
});

describe("findWaiting: the prepared changes must describe this approval", () => {
  async function problemFor(
    prepared: ChangeSummary,
    options: { stage?: string; commit?: string; environments?: EnvironmentTarget[] } = {},
  ): Promise<WaitingApproval | undefined> {
    const stage = options.stage ?? "prod";
    pipeline("orders-api-infra", {
      stages: [approvalStage(stage, E1)],
      executions: options.commit === undefined ? [] : [{ id: E1, commit: options.commit }],
      details: {
        [E1]: [prepareDetail(stage, E1, variables(E1, prepared)), approveDetail(stage, E1)],
      },
    });
    const [waiting] = await findWaiting(
      new CodePipelineClient({}),
      ["orders-api-infra"],
      options.environments ?? ENVIRONMENTS,
    );
    return waiting;
  }

  it("refuses a summary of another unit, commit, environment, account or region", async () => {
    const cases: [Partial<ChangeSummary>, string][] = [
      [
        { unit: "billing-api-infra" },
        "unit billing-api-infra, not this pipeline's orders-api-infra",
      ],
      [{ commit: OTHER }, `commit ${OTHER}, not the run's ${SHA}`],
      [{ environment: "staging" }, "environment staging, not prod"],
      [
        { account: "555555555555" },
        "account 555555555555, not prod's 444444444444 in platform/config",
      ],
      [{ region: "eu-west-1" }, "region eu-west-1, not prod's us-east-1 in platform/config"],
    ];
    for (const [overrides, mismatch] of cases) {
      cp.reset();
      const waiting = await problemFor(summary(E1, undefined, overrides), { commit: SHA });
      expect(waiting?.summary).toBeUndefined();
      expect(waiting?.problem).toBe(
        `the prepared changes are for another target (${mismatch}), so they don't describe this approval`,
      );
    }
  });

  it("refuses a stage that isn't an environment in platform/config", async () => {
    const waiting = await problemFor(summary(E1), { commit: SHA, environments: [STAGING] });
    expect(waiting?.problem).toMatch(/prod is not an environment in platform\/config/);
  });

  it("when the run's commit is unknown, keeps the summary and shows the commit it was prepared for", async () => {
    const waiting = await problemFor(summary(E1));
    expect(waiting?.commit).toBeUndefined();
    expect(waiting?.summary).toEqual(summary(E1));
    const text = renderApprovals("prod", waiting ? [waiting] : []);
    expect(text).toContain("Waiting for approval in prod, commit unknown");
    expect(text).toContain(
      `Prepared for commit ${SHA} (CodePipeline no longer lists this run's commit`,
    );
    expect(approvalSummary("approve", ARN, waiting as WaitingApproval)).toContain(
      `for commit ${SHA} (from the prepared changes)`,
    );
  });
});

describe("renderApprovals", () => {
  const waiting = (s: ChangeSummary | undefined): WaitingApproval => ({
    pipeline: "orders-api-infra",
    environment: "prod",
    action: "Approve",
    token: TOKEN,
    executionId: E1,
    commit: SHA,
    ...(s ? { summary: s } : { problem: "no summary here" }),
  });

  it("shows every change per pipeline and stack, a total, and warns loudly on replacements and removals", () => {
    const text = renderApprovals("prod", [
      waiting(
        summary(E1, [
          stack(),
          stack({
            stackName: "orders-data-prod",
            status: "no-changes",
            counts: {},
            replacements: 0,
            removals: 0,
            changes: [],
          }),
        ]),
      ),
    ]);
    expect(text).toContain(`Waiting for approval in prod, commit ${SHA} (1 pipeline):`);
    expect(text).toContain(`orders-api-infra  execution ${E1}  change set ${nameOf(E1)}`);
    expect(text).toContain("  orders-api-prod: 1 to add, 2 to modify (1 replacement), 1 to remove");
    expect(text).toContain("    + Add      Queue  AWS::SQS::Queue");
    expect(text).toContain("    ~ Modify   Fn  AWS::Lambda::Function");
    expect(text).toContain("    ! Modify   Table  AWS::DynamoDB::Table  REPLACEMENT");
    expect(text).toContain("    ! Remove   Old  AWS::SNS::Topic  policy Delete");
    expect(text).toContain("  orders-data-prod: no changes");
    expect(text).toContain(
      "Total in prod: 1 to add, 2 to modify (1 replacement), 1 to remove, in 2 stacks of 1 pipeline.",
    );
    expect(text).toContain(
      "!!! WARNING: resources will be REPLACED or REMOVED in prod, or may be:",
    );
    expect(text).toContain(
      "!!!  orders-api-infra / orders-api-prod / Table (AWS::DynamoDB::Table): REPLACED: a new resource is created and the old one deleted, with any data in it",
    );
    expect(text).toContain(
      "!!!  orders-api-infra / orders-api-prod / Old (AWS::SNS::Topic): REMOVED (deleted)",
    );
  });

  it("warns on conditional replacements, and counts risky changes left out of a long summary", () => {
    const text = renderApprovals("prod", [
      waiting(
        summary(E1, [
          stack({
            counts: { Modify: 30, Remove: 2 },
            replacements: 1,
            removals: 2,
            changes: [
              {
                action: "Modify",
                logicalId: "Db",
                type: "AWS::RDS::DBCluster",
                replacement: "Conditional",
              },
            ],
            omitted: 31,
          }),
        ]),
      ),
    ]);
    expect(text).toContain("Db (AWS::RDS::DBCluster): MAY BE REPLACED");
    expect(text).toContain("(31 more changes not shown");
    expect(text).toContain("orders-api-prod: 2 more replacements or removals, not listed");
  });

  it("warns that a nested stack's own changes aren't shown", () => {
    const text = renderApprovals("prod", [
      waiting(
        summary(E1, [
          stack({
            counts: { Modify: 1 },
            replacements: 0,
            removals: 0,
            changes: [
              {
                action: "Modify",
                logicalId: "Inner",
                type: "AWS::CloudFormation::Stack",
                replacement: "False",
              },
            ],
          }),
        ]),
      ),
    ]);
    expect(text).toContain(
      "    ! Modify   Inner  AWS::CloudFormation::Stack  NESTED STACK: its own changes are not listed",
    );
    expect(text).toContain(
      "!!!  orders-api-infra / orders-api-prod / Inner (AWS::CloudFormation::Stack): NESTED STACK CHANGED: what changes inside it (replacements and removals included) is not shown here",
    );
  });

  it("says when what will change is unknown, and adds no warning for a stack without risk", () => {
    const text = renderApprovals("prod", [waiting(undefined)]);
    expect(text).toContain("! What will change is unknown: no summary here.");
    const safe = renderApprovals("prod", [
      waiting(
        summary(E1, [
          stack({
            counts: { Add: 1 },
            replacements: 0,
            removals: 0,
            changes: [{ action: "Add", logicalId: "Q", type: "AWS::SQS::Queue" }],
          }),
        ]),
      ),
    ]);
    expect(safe).not.toContain("WARNING");
  });
});

describe("approveCommand", () => {
  it("shows the changes, asks, and approves with the approver's identity and the commit", async () => {
    ordersWaiting();
    pipeline("billing-api-infra", "missing");
    cp.on(PutApprovalResultCommand).resolves({ approvedAt: new Date() });
    const { ctx, events, logs } = context();
    const { output, ok } = await run({}, ctx);
    expect(ok).toBe(true);
    expect(events).toContain("confirm: Approve prod for 1 pipeline?");
    expect(logs.join("\n")).toContain("!!! WARNING");
    expect(approvals()).toEqual([
      {
        pipelineName: "orders-api-infra",
        stageName: "prod",
        actionName: "Approve",
        token: TOKEN,
        result: {
          status: "Approved",
          summary: `Approved with pnpm release:approve by ${ARN} for commit ${SHA}: change set ${nameOf(E1)} (1 to add, 2 to modify (1 replacement), 1 to remove).`,
        },
      },
    ]);
    expect(output).toBe(
      "Approved orders-api-infra (prod): the pipeline now deploys the change set shown.",
    );
  });

  it("approves nothing when the person says no", async () => {
    ordersWaiting();
    const { ctx } = context(undefined, { confirm: false });
    const { output, ok } = await run({}, ctx);
    expect(ok).toBe(true);
    expect(approvals()).toEqual([]);
    expect(output).toBe("Not answered: orders-api-infra (prod).");
  });

  it("approves every pipeline of the environment after one question", async () => {
    ordersWaiting();
    pipeline("billing-api-infra", {
      stages: [approvalStage("prod", E2)],
      executions: [{ id: E2, commit: SHA }],
      details: {
        [E2]: [prepareDetail("prod", E2, variables(E2, billing(E2))), approveDetail("prod", E2)],
      },
    });
    cp.on(PutApprovalResultCommand).resolves({});
    const { ctx, events } = context();
    await run({}, ctx);
    expect(events.filter((e) => e.startsWith("confirm:"))).toEqual([
      "confirm: Approve prod for 2 pipelines?",
    ]);
    expect(approvals().map((a) => a.pipelineName)).toEqual([
      "orders-api-infra",
      "billing-api-infra",
    ]);
  });

  it("rejects with the reason, which lets a newer run through", async () => {
    ordersWaiting();
    cp.on(PutApprovalResultCommand).resolves({});
    const { ctx, events } = context();
    const { output } = await run({ reject: "superseded by 2222222" }, ctx);
    expect(events).toContain("confirm: Reject prod for 1 pipeline?");
    expect(approvals()[0]?.result).toEqual({
      status: "Rejected",
      summary: `Rejected with pnpm release:approve by ${ARN} for commit ${SHA}: superseded by 2222222`,
    });
    expect(output).toContain("Rejected orders-api-infra (prod): the run stops here");
  });

  it("refuses to reject without a reason", async () => {
    const { ctx } = context();
    await expect(run({ reject: " " }, ctx)).rejects.toThrow(/--reject needs a reason/);
  });

  it("refuses to approve what it can't show, but can reject it", async () => {
    pipeline("orders-api-infra", {
      stages: [approvalStage("prod", E1)],
      executions: [{ id: E1, commit: SHA }],
      details: { [E1]: [approveDetail("prod", E1)] },
    });
    cp.on(PutApprovalResultCommand).resolves({});
    const { ctx, events } = context();
    await expect(run({}, ctx)).rejects.toThrow(
      /nothing was approved: what orders-api-infra would deploy to prod can't be shown/,
    );
    expect(events.some((e) => e.startsWith("confirm:"))).toBe(false);
    expect(approvals()).toEqual([]);
    await run({ reject: "old pipeline shape" }, ctx);
    expect(events).toContain("confirm: Reject prod for 1 pipeline?");
    expect(approvals()[0]?.result?.status).toBe("Rejected");
  });

  it("has no option to answer without the question", async () => {
    expect(HELP).not.toContain("--yes");
    ordersWaiting();
    cp.on(PutApprovalResultCommand).resolves({});
    const { ctx } = context(undefined, { interactive: false });
    await run({ yes: true } as ApproveOptions, ctx);
    expect(approvals()).toEqual([]);
  });

  it("without a terminal, only shows the changes, never approves or rejects, and fails", async () => {
    for (const options of [{}, { reject: "superseded" }] as ApproveOptions[]) {
      cp.reset();
      cp.on(GetPipelineStateCommand).rejects(notFound());
      ordersWaiting();
      cp.on(PutApprovalResultCommand).resolves({});
      const { ctx, events, logs } = context(undefined, { interactive: false });
      const { output, ok } = await run(options, ctx);
      expect(ok).toBe(false);
      expect(events.some((e) => e.startsWith("confirm:"))).toBe(false);
      expect(cp.commandCalls(PutApprovalResultCommand)).toHaveLength(0);
      expect(logs.join("\n")).toContain("!!! WARNING");
      expect(logs.join("\n")).toContain(
        "Not answered: approving or rejecting needs a person at an interactive terminal, and there is none here. A person must run this command in their own terminal",
      );
      expect(output).toBe("Not answered: orders-api-infra (prod).");
    }
  });

  it("without a terminal, shows every environment waiting for the commit", async () => {
    pipeline("orders-api-infra", {
      stages: [approvalStage("staging", E1), approvalStage("prod", E3)],
      executions: [
        { id: E1, commit: SHA },
        { id: E3, commit: SHA },
      ],
      details: {
        [E1]: [
          prepareDetail(
            "staging",
            E1,
            variables(
              E1,
              summary(E1, undefined, { environment: "staging", account: "333333333333" }),
            ),
          ),
          approveDetail("staging", E1),
        ],
        [E3]: [prepareDetail("prod", E3, variables(E3)), approveDetail("prod", E3)],
      },
    });
    const { ctx, logs } = context(undefined, { interactive: false });
    const { ok } = await run({}, ctx);
    expect(ok).toBe(false);
    expect(logs.join("\n")).toContain("Waiting for approval in staging");
    expect(logs.join("\n")).toContain("Waiting for approval in prod");
    expect(cp.commandCalls(PutApprovalResultCommand)).toHaveLength(0);
  });

  it("refuses to approve changes prepared for another commit, but can reject them", async () => {
    pipeline("orders-api-infra", {
      stages: [approvalStage("prod", E1)],
      executions: [{ id: E1, commit: SHA }],
      details: {
        [E1]: [
          prepareDetail("prod", E1, variables(E1, summary(E1, undefined, { commit: OTHER }))),
          approveDetail("prod", E1),
        ],
      },
    });
    cp.on(PutApprovalResultCommand).resolves({});
    const { ctx, logs } = context();
    await expect(run({}, ctx)).rejects.toThrow(/nothing was approved/);
    expect(logs.join("\n")).toContain(`commit ${OTHER}, not the run's ${SHA}`);
    expect(approvals()).toEqual([]);
    await run({ reject: "prepared for the wrong commit" }, ctx);
    expect(approvals()[0]?.result?.status).toBe("Rejected");
  });

  it("--json never asks, shows what is waiting, and leaves the approval token out", async () => {
    ordersWaiting();
    const { ctx, events } = context();
    const { output, ok } = await run({ json: true }, ctx);
    expect(ok).toBe(true);
    expect(events.some((e) => e.startsWith("confirm:"))).toBe(false);
    expect(approvals()).toEqual([]);
    const report = JSON.parse(output) as {
      commit: string;
      approver: string;
      results: Record<string, unknown>[];
    };
    expect(report.commit).toBe(SHA);
    expect(report.approver).toBe(ARN);
    expect(report.results[0]).toEqual(
      expect.objectContaining({
        pipeline: "orders-api-infra",
        outcome: "not-answered",
        summary: summary(E1),
      }),
    );
    expect(output).not.toContain(TOKEN);
  });

  it("says so when nothing is waiting", async () => {
    pipeline("orders-api-infra", { stages: [] });
    pipeline("billing-api-infra", "missing");
    const { ctx } = context();
    expect(await run({}, ctx)).toEqual({ output: "Nothing is waiting at an approval.", ok: true });
  });

  describe("which commit", () => {
    function twoCommits(): void {
      ordersWaiting("prod", E1, SHA);
      pipeline("billing-api-infra", {
        stages: [approvalStage("prod", E2)],
        executions: [{ id: E2, commit: OTHER }],
        details: {
          [E2]: [
            prepareDetail("prod", E2, variables(E2, billing(E2, OTHER))),
            approveDetail("prod", E2),
          ],
        },
      });
      cp.on(PutApprovalResultCommand).resolves({});
    }

    it("matches a short commit ID", async () => {
      twoCommits();
      const { ctx } = context();
      await run({ commit: "2222222" }, ctx);
      expect(approvals().map((a) => a.pipelineName)).toEqual(["billing-api-infra"]);
    });

    it("resolves a git ref", async () => {
      twoCommits();
      const { ctx } = context();
      await run({ commit: "HEAD" }, ctx);
      expect(approvals().map((a) => a.pipelineName)).toEqual(["orders-api-infra"]);
    });

    it("names what is waiting when the commit isn't", async () => {
      twoCommits();
      const { ctx } = context();
      await expect(run({ commit: "3333333" }, ctx)).rejects.toThrow(
        /no pipeline is waiting at an approval for 3333333. Waiting now:\n {2}- 1111111 \(prod: orders-api-infra\)\n {2}- 2222222 \(prod: billing-api-infra\)/,
      );
    });

    it("asks which commit when several wait", async () => {
      twoCommits();
      const { ctx, events } = context(undefined, { choose: "2222222 (prod: billing-api-infra)" });
      await run({}, ctx);
      expect(events).toContain(
        "choose: 1111111 (prod: orders-api-infra), 2222222 (prod: billing-api-infra)",
      );
      expect(approvals().map((a) => a.pipelineName)).toEqual(["billing-api-infra"]);
    });

    it("takes fewer than 7 characters only as a git ref, never as a commit ID prefix", async () => {
      twoCommits();
      const { ctx, events } = context();
      await expect(run({ commit: "1111" }, ctx)).rejects.toThrow(
        /no pipeline is waiting at an approval for 1111/,
      );
      expect(events).toContain("git rev-parse --verify --quiet 1111^{commit}");
      expect(approvals()).toEqual([]);
    });

    it("requires the commit when it can't ask", async () => {
      twoCommits();
      const { ctx } = context(undefined, { interactive: false });
      await expect(run({}, ctx)).rejects.toThrow(
        /several commits are waiting at an approval and there is no terminal to ask in; pass the one you mean/,
      );
      expect(approvals()).toEqual([]);
    });
  });

  describe("which environment", () => {
    function twoEnvironments(): void {
      pipeline("orders-api-infra", {
        stages: [approvalStage("staging", E1), approvalStage("prod", E3)],
        executions: [
          { id: E1, commit: SHA },
          { id: E3, commit: SHA },
        ],
        details: {
          [E1]: [
            prepareDetail(
              "staging",
              E1,
              variables(
                E1,
                summary(E1, undefined, { environment: "staging", account: STAGING.account }),
              ),
            ),
            approveDetail("staging", E1),
          ],
          [E3]: [prepareDetail("prod", E3, variables(E3)), approveDetail("prod", E3)],
        },
      });
      pipeline("billing-api-infra", "missing");
      cp.on(PutApprovalResultCommand).resolves({});
    }

    it("--env answers only that environment", async () => {
      twoEnvironments();
      const { ctx } = context();
      await run({ env: "staging" }, ctx);
      expect(approvals().map((a) => [a.stageName, a.token])).toEqual([["staging", TOKEN]]);
    });

    it("asks environment by environment, in config order", async () => {
      twoEnvironments();
      const { ctx, events } = context();
      await run({}, ctx);
      expect(events.filter((e) => e.startsWith("confirm:"))).toEqual([
        "confirm: Approve staging for 1 pipeline?",
        "confirm: Approve prod for 1 pipeline?",
      ]);
    });

    it("an environment with nothing waiting says where it waits", async () => {
      ordersWaiting();
      const { ctx } = context();
      await expect(run({ env: "staging" }, ctx)).rejects.toThrow(
        `nothing is waiting for approval in staging for ${SHA}; it is waiting in: prod.`,
      );
    });
  });

  describe("errors", () => {
    it("an expired SSO sign-in says to run aws sso login with the profile", async () => {
      const { ctx } = context((line) => (line.startsWith("aws sts") ? EXPIRED : undefined));
      await expect(run({}, ctx)).rejects.toThrow(
        "the AWS sign-in for profile devops-admin has expired or is missing. Fix: run `aws sso login --profile devops-admin`, then run this again.",
      );
      expect(cp.calls()).toHaveLength(0);
    });

    it("a sign-in that expires while reading or approving gives the same advice", async () => {
      const expired = new Error("The SSO session associated with this profile has expired");
      expired.name = "CredentialsProviderError";
      cp.on(GetPipelineStateCommand).rejects(expired);
      const { ctx } = context();
      await expect(run({}, ctx)).rejects.toThrow(/aws sso login --profile devops-admin/);

      cp.reset();
      cp.on(GetPipelineStateCommand).rejects(notFound());
      ordersWaiting();
      cp.on(PutApprovalResultCommand).rejects(expired);
      await expect(run({}, ctx)).rejects.toThrow(/aws sso login --profile devops-admin/);
    });

    it("refuses a profile for another account", async () => {
      const { ctx } = context((line) =>
        line.startsWith("aws sts") ? identity("999999999999") : undefined,
      );
      await expect(run({ profile: "other" }, ctx)).rejects.toThrow(
        /profile other signs in to account 999999999999, not the devops account 123456789012/,
      );
    });

    it("no permission to approve names the IAM action and the approval's ARN", async () => {
      ordersWaiting();
      const denied = new Error(
        `User: ${ARN} is not authorized to perform: codepipeline:PutApprovalResult`,
      );
      denied.name = "AccessDeniedException";
      cp.on(PutApprovalResultCommand).rejects(denied);
      const { ctx } = context();
      const { output, ok } = await run({}, ctx);
      expect(ok).toBe(false);
      expect(output).toBe(
        `FAILED orders-api-infra (prod): not allowed: ${ARN} needs codepipeline:PutApprovalResult on arn:aws:codepipeline:us-east-1:123456789012:orders-api-infra/prod/Approve. Ask the platform owners for it.`,
      );
    });

    it("no permission to read the pipelines names the read actions", async () => {
      const denied = new Error("not authorized to perform: codepipeline:GetPipelineState");
      denied.name = "AccessDeniedException";
      cp.on(GetPipelineStateCommand).rejects(denied);
      const { ctx } = context();
      await expect(run({}, ctx)).rejects.toThrow(
        /may not read the pipelines: it needs codepipeline:GetPipelineState, codepipeline:ListPipelineExecutions and codepipeline:ListActionExecutions/,
      );
    });

    it("an approval answered meanwhile says to look again", async () => {
      ordersWaiting();
      // CodePipeline's own message, which mentions "expired" like a sign-in error does.
      const gone = new Error("The approval request already received a response or has expired.");
      gone.name = "InvalidApprovalTokenException";
      cp.on(PutApprovalResultCommand).rejects(gone);
      const { ctx } = context();
      const { output, ok } = await run({}, ctx);
      expect(ok).toBe(false);
      expect(output).toContain("already answered or has expired");
    });
  });
});

describe("helpers", () => {
  it("keeps the approval summary within CodePipeline's 512 characters", () => {
    const text = approvalSummary(
      "reject",
      ARN,
      {
        pipeline: "p",
        environment: "prod",
        action: "Approve",
        token: TOKEN,
        executionId: E1,
        commit: SHA,
      },
      "x".repeat(1000),
    );
    expect(text).toHaveLength(512);
    expect(text.endsWith("...")).toBe(true);
  });

  it("decodes what the pipeline encodes", () => {
    expect(decodeSummary(encode(summary(E1)))).toEqual(summary(E1));
    expect(() => decodeSummary("not base64 gzip")).toThrow(/can't be read/);
  });

  it("the help tells agents never to approve on their own", () => {
    expect(HELP).toContain(
      "Agents: never approve or reject a deploy on your own, and never to prod.",
    );
    expect(HELP).toContain("--reject");
  });
});
