import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type ActionExecutionDetail,
  CodePipelineClient,
  GetPipelineExecutionCommand,
  GetPipelineStateCommand,
  ListActionExecutionsCommand,
  ListPipelineExecutionsCommand,
  PipelineExecutionNotFoundException,
  type PipelineExecutionStatus,
  PipelineNotFoundException,
  StartPipelineExecutionCommand,
} from "@aws-sdk/client-codepipeline";
import { type DevopsAccount, findRepoRoot } from "@launchway/config";
import { type Events, fakeRunner, type Reply } from "@launchway/platform-shared/testing";
import { mockClient } from "aws-sdk-client-mock";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { AffectedResult } from "./affected.ts";
import {
  GITHUB_ACTIONS_ROLE_NAME,
  lastSuccessfulPush,
  type Plan,
  type PlannedUnit,
  plan,
  type Reporter,
  start,
  waitForSuccess,
} from "./ci.ts";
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

const SHA = "b".repeat(40);
const BEFORE = "a".repeat(40);
const LAST = "c".repeat(40);
const REPO_ROOT = findRepoRoot(import.meta.dirname);

const REAL: DevopsAccount = {
  ...configDevops,
  account: "123456789012",
  budget: { monthlyUsd: 20, email: "billing@company.test" },
  alertEmail: "alerts@company.test",
};

function reporter() {
  const outputs: Record<string, string> = {};
  const summary: string[] = [];
  const logs: string[] = [];
  const r: Reporter = {
    output: (name, value) => {
      outputs[name] = value;
    },
    summary: (markdown) => summary.push(markdown),
    log: (line) => logs.push(line),
  };
  return { r, outputs, summary, logs };
}

const affectedResult = (over: Partial<AffectedResult> = {}): AffectedResult => ({
  base: BEFORE,
  head: SHA,
  reason: "diff",
  units: ["orders-api-infra"],
  pipelinesFirst: false,
  pipelinesUnit: "platform-pipelines",
  addedUnits: [],
  removedUnits: [],
  pythonChanged: [],
  ...over,
});

function planContext(options: {
  devops?: DevopsAccount;
  onMain?: boolean;
  last?: string | Error;
  result?: AffectedResult;
}) {
  const events: Events = [];
  const runner = fakeRunner(events, (line): Reply => {
    const ref = /^git rev-parse --verify --quiet (\S+)\^\{commit\}$/.exec(line)?.[1];
    if (ref !== undefined)
      return [SHA, BEFORE, LAST].includes(ref) ? { stdout: ref } : { status: 1 };
    if (line === `git merge-base --is-ancestor ${SHA} refs/remotes/origin/main`) {
      return { status: options.onMain === false ? 1 : 0 };
    }
    if (line.startsWith("git merge-base --is-ancestor")) return { status: 0 };
    return undefined;
  });
  const rep = reporter();
  const calls: { base?: string; head: string }[] = [];
  const dir = mkdtempSync(path.join(tmpdir(), "release-ci-"));
  temps.push(dir);
  const out = path.join(dir, "plan.json");
  return {
    ...rep,
    calls,
    out,
    ctx: {
      runner,
      repoRoot: "/repo",
      devops: options.devops ?? REAL,
      reporter: rep.r,
      lastDeployed: async () => {
        if (options.last instanceof Error) throw options.last;
        return options.last;
      },
      affected: async (_: unknown, o: { base?: string; head: string }) => {
        calls.push(o);
        return options.result ?? affectedResult();
      },
      findUnits: () => [
        {
          name: "orders-api-infra",
          root: "domains/orders/projects/orders-api/infra",
          kind: "project" as const,
          domain: "orders",
        },
        { name: "platform-pipelines", root: "platform/pipelines", kind: "pipelines" as const },
      ],
      environments: ["staging", "prod"],
    },
  };
}

describe("plan", () => {
  it("skips, successfully and with a summary, while the devops account is a placeholder", async () => {
    const t = planContext({ devops: PLACEHOLDER_DEVOPS });
    const result = await plan({ event: "push", head: SHA, before: BEFORE, out: t.out }, t.ctx);
    expect(result).toBeUndefined();
    expect(t.outputs).toEqual({ deploy: "false" });
    expect(t.summary.join("\n")).toContain("## Deploy: skipped");
    expect(t.summary.join("\n")).toContain("111111111111 is a placeholder");
    expect(t.calls).toHaveLength(0);
  });

  it("refuses a commit that is not on main", async () => {
    const t = planContext({ onMain: false });
    await expect(
      plan({ event: "workflow_dispatch", head: SHA, out: t.out }, t.ctx),
    ).rejects.toThrow(/is not on main/);
  });

  it("on a push, compares with the last deployed commit, and writes the plan and outputs", async () => {
    const t = planContext({ last: LAST, result: affectedResult({ base: LAST }) });
    const planned = await plan({ event: "push", head: SHA, before: BEFORE, out: t.out }, t.ctx);
    expect(t.calls).toEqual([{ base: LAST, head: SHA }]);
    expect(planned).toEqual({
      sha: SHA,
      base: LAST,
      region: "us-east-1",
      account: "123456789012",
      units: ["orders-api-infra"],
      pipelinesFirst: false,
      pipelinesUnit: "platform-pipelines",
      deployUnits: [
        { name: "orders-api-infra", kind: "project", domain: "orders" },
        { name: "platform-pipelines", kind: "pipelines" },
      ],
      firstEnvironment: "staging",
    });
    expect(JSON.parse(readFileSync(t.out, "utf8"))).toEqual(planned);
    expect(t.outputs).toEqual({
      deploy: "true",
      "role-arn": "arn:aws:iam::123456789012:role/platform-github-actions",
      region: "us-east-1",
    });
    expect(t.summary.join("\n")).toContain("Affected by `ccccccc..bbbbbbb`: `orders-api-infra`.");
  });

  it("on a push, falls back to the push's previous commit when the last deploy can't be read", async () => {
    const t = planContext({ last: new Error("403") });
    await plan({ event: "push", head: SHA, before: BEFORE, out: t.out }, t.ctx);
    expect(t.calls).toEqual([{ base: BEFORE, head: SHA }]);
    expect(t.logs[0]).toContain("Could not read the last successful deploy run: 403");
  });

  it("a manual run without base includes every unit", async () => {
    const t = planContext({});
    await plan({ event: "workflow_dispatch", head: SHA, base: "", out: t.out }, t.ctx);
    expect(t.calls).toEqual([{ head: SHA }]);
  });

  it("nothing affected: says so and doesn't ask for AWS credentials", async () => {
    const t = planContext({ result: affectedResult({ units: [] }) });
    expect(
      await plan({ event: "push", head: SHA, before: BEFORE, out: t.out }, t.ctx),
    ).toBeUndefined();
    expect(t.outputs).toEqual({ deploy: "false" });
    expect(t.summary.join("\n")).toContain("No deploy unit is affected by `aaaaaaa..bbbbbbb`");
  });
});

const cp = mockClient(CodePipelineClient);
beforeEach(() => cp.reset());

const DEPLOY_UNITS: PlannedUnit[] = [
  { name: "invoice-worker-infra", kind: "project", domain: "orders" },
  { name: "orders-api-infra", kind: "project", domain: "orders" },
  { name: "platform-pipelines", kind: "pipelines" },
];

const PLAN: Plan = {
  sha: SHA,
  base: BEFORE,
  region: "us-east-1",
  account: "123456789012",
  units: ["invoice-worker-infra", "orders-api-infra", "platform-pipelines"],
  pipelinesFirst: false,
  pipelinesUnit: "platform-pipelines",
  deployUnits: DEPLOY_UNITS,
  firstEnvironment: "staging",
};

const notFound = () => new PipelineNotFoundException({ message: "not found", $metadata: {} });
const executionNotVisible = () =>
  new PipelineExecutionNotFoundException({
    message:
      "Pipeline Execution with id 'p1' does not exist in pipeline with name 'platform-pipelines'",
    $metadata: {},
  });

describe("start", () => {
  it("starts every pipeline pinned to the commit through the Source action", async () => {
    cp.on(StartPipelineExecutionCommand).callsFake(({ name }) => ({
      pipelineExecutionId: `x-${name}`,
    }));
    const t = reporter();
    expect(await start(PLAN, { client: new CodePipelineClient({}), reporter: t.r })).toBe(0);
    const inputs = cp.commandCalls(StartPipelineExecutionCommand).map((c) => c.args[0].input);
    expect(inputs).toEqual(
      PLAN.units.map((name) => ({
        name,
        sourceRevisions: [{ actionName: "Source", revisionType: "COMMIT_ID", revisionValue: SHA }],
      })),
    );
    const summary = t.summary.join("\n");
    expect(summary).toContain(
      "| `orders-api-infra` | `x-orders-api-infra` | [open](https://us-east-1.console.aws.amazon.com/codesuite/codepipeline/pipelines/orders-api-infra/executions/x-orders-api-infra/timeline?region=us-east-1) |",
    );
    expect(summary).toContain(`pnpm release:status ${SHA}`);
  });

  it("starts the pipelines app first and waits for it to succeed", async () => {
    const order: string[] = [];
    cp.on(StartPipelineExecutionCommand).callsFake(({ name }) => {
      order.push(`start ${name}`);
      return { pipelineExecutionId: `x-${name}` };
    });
    let polls = 0;
    cp.on(GetPipelineExecutionCommand).callsFake(({ pipelineName }) => {
      order.push(`poll ${pipelineName}`);
      polls += 1;
      return { pipelineExecution: { status: polls < 3 ? "InProgress" : "Succeeded" } };
    });
    const t = reporter();
    const code = await start(
      { ...PLAN, pipelinesFirst: true },
      { client: new CodePipelineClient({}), reporter: t.r, sleep: async () => {}, pollMs: 1 },
    );
    expect(code).toBe(0);
    expect(order).toEqual([
      "start platform-pipelines",
      "poll platform-pipelines",
      "poll platform-pipelines",
      "poll platform-pipelines",
      "start invoice-worker-infra",
      "start orders-api-infra",
    ]);
  });

  it("asks again while a just-started execution is not visible yet", async () => {
    cp.on(StartPipelineExecutionCommand).callsFake(({ name }) => ({
      pipelineExecutionId: `x-${name}`,
    }));
    cp.on(GetPipelineExecutionCommand)
      .rejectsOnce(executionNotVisible())
      .rejectsOnce(executionNotVisible())
      .resolves({ pipelineExecution: { status: "Succeeded" } });
    const waits: number[] = [];
    const t = reporter();
    const code = await start(
      { ...PLAN, pipelinesFirst: true },
      {
        client: new CodePipelineClient({}),
        reporter: t.r,
        sleep: async (ms) => {
          waits.push(ms);
        },
        pollMs: 1,
      },
    );
    expect(code).toBe(0);
    expect(waits).toEqual([5_000, 5_000]);
    expect(cp.commandCalls(StartPipelineExecutionCommand).map((c) => c.args[0].input.name)).toEqual(
      ["platform-pipelines", "invoice-worker-infra", "orders-api-infra"],
    );
  });

  it("gives up after a minute when the execution never becomes visible", async () => {
    cp.on(StartPipelineExecutionCommand).resolves({ pipelineExecutionId: "p1" });
    cp.on(GetPipelineExecutionCommand).rejects(executionNotVisible());
    const t = reporter();
    await expect(
      start(
        { ...PLAN, pipelinesFirst: true },
        { client: new CodePipelineClient({}), reporter: t.r, sleep: async () => {} },
      ),
    ).rejects.toThrow(/does not exist in pipeline/);
    expect(cp.commandCalls(GetPipelineExecutionCommand)).toHaveLength(12);
    expect(cp.commandCalls(StartPipelineExecutionCommand)).toHaveLength(1);
  });

  it("stops when the pipelines app fails, without starting the others", async () => {
    cp.on(StartPipelineExecutionCommand).resolves({ pipelineExecutionId: "p1" });
    cp.on(GetPipelineExecutionCommand).resolves({
      pipelineExecution: { status: "Failed", statusSummary: "deploy failed" },
    });
    cp.on(ListActionExecutionsCommand).resolves({
      actionExecutionDetails: [{ stageName: "devops", actionName: "Deploy", status: "Failed" }],
    });
    const t = reporter();
    await expect(
      start(
        { ...PLAN, pipelinesFirst: true },
        { client: new CodePipelineClient({}), reporter: t.r, sleep: async () => {} },
      ),
    ).rejects.toThrow(
      "platform-pipelines execution p1 ended as Failed: deploy failed. The other pipelines were not started.",
    );
    expect(cp.commandCalls(StartPipelineExecutionCommand)).toHaveLength(1);
  });

  it("counts the pipelines app as deployed when updating its own pipeline ended the run but its devops stage succeeded", async () => {
    cp.on(StartPipelineExecutionCommand).callsFake(({ name }) => ({
      pipelineExecutionId: `x-${name}`,
    }));
    cp.on(GetPipelineExecutionCommand).resolves({ pipelineExecution: { status: "Failed" } });
    cp.on(ListActionExecutionsCommand, {
      pipelineName: "platform-pipelines",
      filter: { pipelineExecutionId: "x-platform-pipelines" },
    }).resolves({
      actionExecutionDetails: [
        { stageName: "Source", actionName: "Source", status: "Succeeded" },
        { stageName: "Build", actionName: "Build", status: "Succeeded" },
        { stageName: "devops", actionName: "Deploy", status: "Succeeded" },
      ],
    });
    const t = reporter();
    const code = await start(
      { ...PLAN, pipelinesFirst: true },
      { client: new CodePipelineClient({}), reporter: t.r, sleep: async () => {} },
    );
    expect(code).toBe(0);
    expect(cp.commandCalls(StartPipelineExecutionCommand)).toHaveLength(3);
    expect(t.logs.join("\n")).toContain(
      "platform-pipelines execution x-platform-pipelines ended as Failed, but its devops stage succeeded (it updated its own pipeline): counting it as deployed.",
    );
  });

  it("times out waiting for the pipelines app", async () => {
    cp.on(GetPipelineExecutionCommand).resolves({ pipelineExecution: { status: "InProgress" } });
    let clock = 0;
    await expect(
      waitForSuccess(
        {
          client: new CodePipelineClient({}),
          reporter: reporter().r,
          sleep: async (ms) => {
            clock += ms;
          },
          now: () => clock,
          pollMs: 60_000,
          timeoutMs: 5 * 60_000,
        },
        "platform-pipelines",
        "p1",
      ),
    ).rejects.toThrow("platform-pipelines execution p1 is still InProgress after 5 minutes.");
  });

  it("a missing pipeline fails the step and says the pipelines app must be deployed, after starting the others", async () => {
    cp.on(StartPipelineExecutionCommand).resolves({ pipelineExecutionId: "e1" });
    cp.on(StartPipelineExecutionCommand, { name: "invoice-worker-infra" }).rejects(notFound());
    const t = reporter();
    const code = await start(PLAN, { client: new CodePipelineClient({}), reporter: t.r });
    expect(code).toBe(1);
    expect(cp.commandCalls(StartPipelineExecutionCommand)).toHaveLength(3);
    expect(t.summary.join("\n")).toContain(
      "| `invoice-worker-infra` | not started: pipeline invoice-worker-infra doesn't exist in the devops account. The pipelines app (platform/pipelines) must be deployed first",
    );
  });

  it("a missing pipelines app pipeline fails before anything else starts", async () => {
    cp.on(StartPipelineExecutionCommand).rejects(notFound());
    await expect(
      start(
        { ...PLAN, pipelinesFirst: true },
        { client: new CodePipelineClient({}), reporter: reporter().r },
      ),
    ).rejects.toThrow(
      /pipeline platform-pipelines doesn't exist[\s\S]*The other pipelines were not started/,
    );
    expect(cp.commandCalls(StartPipelineExecutionCommand)).toHaveLength(1);
  });
});

/** A fake clock: `sleep` moves it forward. */
function clock(startAt = 1_000_000_000_000) {
  let t = startAt;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
    at: () => t,
  };
}

const OLD = "d".repeat(40);
const NEWER = "e".repeat(40);

describe("start: runs the pipelines update ended", () => {
  // The pipelines app changed: only it is affected, so the others' runs are not started anyway.
  const UPDATE: Plan = {
    ...PLAN,
    units: ["platform-pipelines"],
    pipelinesFirst: true,
  };

  function setup(options: {
    status?: PipelineExecutionStatus | PipelineExecutionStatus[];
    actions?: ActionExecutionDetail[];
    stopTrigger?: { reason: string };
    updatedOffset?: number;
    startedOffset?: number;
    commit?: string;
    ancestor?: boolean;
  }) {
    const c = clock();
    const startAt = c.now();
    cp.on(StartPipelineExecutionCommand).callsFake(({ name }) => ({
      pipelineExecutionId: `x-${name}`,
    }));
    cp.on(GetPipelineExecutionCommand, { pipelineName: "platform-pipelines" }).resolves({
      pipelineExecution: { status: "Succeeded" },
    });
    cp.on(GetPipelineStateCommand).callsFake(({ name }) => ({
      pipelineName: name,
      // Updated while the pipelines app deployed, unless told otherwise.
      updated: new Date(startAt + (options.updatedOffset ?? 120_000)),
    }));
    const statuses = [options.status ?? "Failed"].flat();
    let call = 0;
    cp.on(ListPipelineExecutionsCommand, { pipelineName: "orders-api-infra" }).callsFake(() => {
      const status = statuses[Math.min(call, statuses.length - 1)];
      call += 1;
      return {
        pipelineExecutionSummaries: [
          {
            pipelineExecutionId: "old-run",
            status,
            startTime: new Date(startAt + (options.startedOffset ?? -3_600_000)),
            sourceRevisions: [{ actionName: "Source", revisionId: options.commit ?? OLD }],
            ...(options.stopTrigger ? { stopTrigger: options.stopTrigger } : {}),
          },
        ],
      };
    });
    // The invoice worker's latest run succeeded before the update: nothing to start again.
    cp.on(ListPipelineExecutionsCommand, { pipelineName: "invoice-worker-infra" }).resolves({
      pipelineExecutionSummaries: [
        {
          pipelineExecutionId: "done",
          status: "Succeeded",
          startTime: new Date(startAt - 7_200_000),
        },
      ],
    });
    cp.on(ListActionExecutionsCommand, { pipelineName: "orders-api-infra" }).resolves({
      actionExecutionDetails: options.actions ?? [
        { stageName: "Source", actionName: "Source", status: "Succeeded" },
        { stageName: "Build", actionName: "Build", status: "Succeeded" },
        { stageName: "staging", actionName: "Deploy", status: "Succeeded" },
        { stageName: "approve-prod", actionName: "Approve", status: "Abandoned" },
      ],
    });
    const t = reporter();
    const ancestors: [string, string][] = [];
    const run = () =>
      start(UPDATE, {
        client: new CodePipelineClient({}),
        reporter: t.r,
        sleep: c.sleep,
        now: c.now,
        pollMs: 60_000,
        isAncestor: async (a, b) => {
          ancestors.push([a, b]);
          return options.ancestor ?? true;
        },
      });
    const startedNames = () =>
      cp.commandCalls(StartPipelineExecutionCommand).map((call) => call.args[0].input);
    return { t, run, startedNames, ancestors };
  }

  it("starts again, on the plan's commit, a run the update ended while it waited at an approval", async () => {
    const s = setup({ status: "Cancelled" });
    expect(await s.run()).toBe(0);
    expect(s.startedNames()).toEqual([
      expect.objectContaining({ name: "platform-pipelines" }),
      {
        name: "orders-api-infra",
        sourceRevisions: [{ actionName: "Source", revisionType: "COMMIT_ID", revisionValue: SHA }],
      },
    ]);
    expect(s.ancestors).toEqual([[OLD, SHA]]);
    expect(s.t.summary.join("\n")).toContain(
      "Started again, because the pipelines update ended their runs: `orders-api-infra` (was `old-run`).",
    );
  });

  it("starts an ended run again on its own commit when that one is newer than the plan's", async () => {
    const s = setup({ commit: NEWER, ancestor: false });
    expect(await s.run()).toBe(0);
    expect(s.startedNames()[1]).toEqual({
      name: "orders-api-infra",
      sourceRevisions: [{ actionName: "Source", revisionType: "COMMIT_ID", revisionValue: NEWER }],
    });
  });

  it("waits for a run to finish its running actions, then starts it again", async () => {
    const s = setup({ status: ["InProgress", "InProgress", "Failed"] });
    expect(await s.run()).toBe(0);
    expect(s.startedNames().map((i) => i.name)).toEqual(["platform-pipelines", "orders-api-infra"]);
  });

  it("leaves alone a run with a failed action: it really failed, and alerted", async () => {
    const s = setup({
      actions: [
        { stageName: "Build", actionName: "Build", status: "Succeeded" },
        { stageName: "staging", actionName: "Deploy", status: "Failed" },
      ],
    });
    expect(await s.run()).toBe(0);
    expect(s.startedNames().map((i) => i.name)).toEqual(["platform-pipelines"]);
  });

  it("leaves alone a run a person stopped", async () => {
    const s = setup({ status: "Stopped", stopTrigger: { reason: "bad commit" } });
    expect(await s.run()).toBe(0);
    expect(s.startedNames().map((i) => i.name)).toEqual(["platform-pipelines"]);
    expect(s.t.logs.join("\n")).toContain("was stopped by a person");
  });

  it("leaves alone pipelines this update didn't change, and runs that started after it", async () => {
    const notUpdated = setup({ updatedOffset: -86_400_000 });
    expect(await notUpdated.run()).toBe(0);
    expect(notUpdated.startedNames().map((i) => i.name)).toEqual(["platform-pipelines"]);
    cp.reset();
    const later = setup({ startedOffset: 600_000 });
    expect(await later.run()).toBe(0);
    expect(later.startedNames().map((i) => i.name)).toEqual(["platform-pipelines"]);
  });

  it("fails the step when a run is still finishing when time is up, so a person checks it", async () => {
    const s = setup({ status: "InProgress" });
    expect(await s.run()).toBe(1);
    expect(s.startedNames().map((i) => i.name)).toEqual(["platform-pipelines"]);
    expect(s.t.summary.join("\n")).toContain(
      "| `orders-api-infra` | not started: run old-run was still finishing after the pipelines update",
    );
  });

  it("checks nothing when the pipelines app was not deployed first", async () => {
    cp.on(StartPipelineExecutionCommand).resolves({ pipelineExecutionId: "e" });
    expect(await start(PLAN, { client: new CodePipelineClient({}), reporter: reporter().r })).toBe(
      0,
    );
    expect(cp.commandCalls(GetPipelineStateCommand)).toHaveLength(0);
  });
});

describe("start: a domain's infra deploys before its projects", () => {
  const UNITS: PlannedUnit[] = [
    { name: "billing-api-infra", kind: "project", domain: "billing" },
    { name: "orders-api-infra", kind: "project", domain: "orders" },
    { name: "orders-infra", kind: "domain-infra", domain: "orders" },
    { name: "invoice-worker-infra", kind: "project", domain: "orders" },
    { name: "platform-pipelines", kind: "pipelines" },
    { name: "web-site", kind: "site" },
  ];
  const ORDERED: Plan = {
    ...PLAN,
    units: ["billing-api-infra", "orders-api-infra", "orders-infra", "web-site"],
    deployUnits: UNITS,
  };

  function setup(infra: { statuses: PipelineExecutionStatus[]; stagingAfter?: number }) {
    const c = clock();
    const order: string[] = [];
    cp.on(StartPipelineExecutionCommand).callsFake(({ name }) => {
      order.push(`start ${name}`);
      return { pipelineExecutionId: `x-${name}` };
    });
    let polls = 0;
    cp.on(GetPipelineExecutionCommand, { pipelineName: "orders-infra" }).callsFake(() => {
      order.push("poll orders-infra");
      const status = infra.statuses[Math.min(polls, infra.statuses.length - 1)];
      polls += 1;
      return { pipelineExecution: { status } };
    });
    cp.on(ListActionExecutionsCommand, {
      pipelineName: "orders-infra",
      filter: { pipelineExecutionId: "x-orders-infra" },
    }).callsFake(() => ({
      actionExecutionDetails: [
        { stageName: "Build", actionName: "Build", status: "Succeeded" },
        ...(polls > (infra.stagingAfter ?? Number.POSITIVE_INFINITY)
          ? [
              {
                stageName: "staging",
                actionName: "Deploy",
                status: "Succeeded" as const,
              },
            ]
          : []),
      ],
    }));
    const t = reporter();
    const run = () =>
      start(ORDERED, {
        client: new CodePipelineClient({}),
        reporter: t.r,
        sleep: c.sleep,
        now: c.now,
        pollMs: 60_000,
        domainTimeoutMs: 10 * 60_000,
      });
    return { order, run, t };
  }

  it("starts the domain infra and the units that don't wait at once, and its projects once it has deployed to the first environment", async () => {
    const s = setup({ statuses: ["InProgress"], stagingAfter: 2 });
    expect(await s.run()).toBe(0);
    expect(s.order).toEqual([
      "start orders-infra",
      "start billing-api-infra",
      "start web-site",
      "poll orders-infra",
      "poll orders-infra",
      "poll orders-infra",
      "start orders-api-infra",
    ]);
    expect(s.t.logs.join("\n")).toContain(
      "Waiting for orders-infra (x-orders-infra) to deploy to staging before starting orders-api-infra.",
    );
  });

  it("doesn't start the projects when the domain infra fails first", async () => {
    const s = setup({ statuses: ["InProgress", "Failed"] });
    expect(await s.run()).toBe(1);
    expect(s.order.filter((e) => e.startsWith("start"))).toEqual([
      "start orders-infra",
      "start billing-api-infra",
      "start web-site",
    ]);
    expect(s.t.summary.join("\n")).toContain(
      "| `orders-api-infra` | not started: orders-infra, its domain's infra, ended as Failed (execution x-orders-infra) before deploying to staging",
    );
  });

  it("gives up after the wait, saying the domain infra may wait for an approval", async () => {
    const s = setup({ statuses: ["InProgress"] });
    expect(await s.run()).toBe(1);
    expect(s.order).not.toContain("start orders-api-infra");
    expect(s.t.summary.join("\n")).toContain(
      "orders-infra, its domain's infra, had not deployed to staging after 10 minutes (execution x-orders-infra; it may be waiting for an approval)",
    );
  });

  it("starts projects at once when their domain's infra is not part of this run", async () => {
    const s = setup({ statuses: ["InProgress"] });
    const code = await start(
      { ...ORDERED, units: ["orders-api-infra", "invoice-worker-infra"] },
      { client: new CodePipelineClient({}), reporter: s.t.r },
    );
    expect(code).toBe(0);
    expect(s.order).toEqual(["start orders-api-infra", "start invoice-worker-infra"]);
  });

  it("doesn't start the projects when the domain infra's pipeline can't be started", async () => {
    const s = setup({ statuses: ["InProgress"] });
    cp.on(StartPipelineExecutionCommand, { name: "orders-infra" }).rejects(notFound());
    expect(await s.run()).toBe(1);
    expect(s.t.summary.join("\n")).toContain(
      "| `orders-api-infra` | not started: orders-infra, its domain's infra, could not be started",
    );
  });
});

describe("lastSuccessfulPush", () => {
  it("asks GitHub for the last successful push run of the workflow on main", async () => {
    const urls: string[] = [];
    const fake = (async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify({ workflow_runs: [{ head_sha: LAST }] }));
    }) as unknown as typeof fetch;
    expect(
      await lastSuccessfulPush({ GITHUB_TOKEN: "t", GITHUB_REPOSITORY: "o/r" }, "deploy.yml", fake),
    ).toBe(LAST);
    expect(urls).toEqual([
      "https://api.github.com/repos/o/r/actions/workflows/deploy.yml/runs?branch=main&event=push&status=success&per_page=1",
    ]);
  });

  it("without a token there is nothing to ask", async () => {
    expect(await lastSuccessfulPush({}, "deploy.yml")).toBeUndefined();
  });
});

describe("the GitHub role", () => {
  it("has the name platform/accounts gives it", () => {
    const source = readFileSync(path.join(REPO_ROOT, "packages/accounts/src/devops.ts"), "utf8");
    expect(source).toContain(`GITHUB_ACTIONS_ROLE_NAME = "${GITHUB_ACTIONS_ROLE_NAME}"`);
  });
});
