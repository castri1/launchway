import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DevopsAccount, Environment, PipelineComputeChoice } from "@launchway/config";
import type { DeployUnit } from "@launchway/platform-shared";
import {
  type Events,
  EXPIRED,
  fakePrompter,
  fakeRunner,
  identity,
  type Reply,
} from "@launchway/platform-shared/testing";
import { afterAll, describe, expect, it } from "vitest";
import { type BuildInfo, buildsSince, cliCodeBuild, toBuildInfo } from "./codebuild.ts";
import {
  type ComputeContext,
  type ComputeReport,
  computeCommand,
  formatSeconds,
  type PipelineStep,
  parseDays,
  pipelineSteps,
  projectName,
  renderCompute,
  type StepReport,
  stepReport,
  suggest,
} from "./compute.ts";
import { testDevops as configDevops, testEnvironment } from "./test-fixtures.ts";

const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const DEFAULTS: PipelineComputeChoice = { build: "arm-small", deploy: "arm-small" };
const template = testEnvironment;
// Every account here has the account setup that environments needing approval rely on (the
// change-set role, platform/config `accountSetupVersion`).
const env = (name: string, account: string, approvalBefore?: boolean): Environment => ({
  ...template,
  name,
  account,
  accountSetupVersion: 1,
  ...(approvalBefore !== undefined ? { approvalBefore } : {}),
});
const STAGING = env("staging", "200000000002");
const PROD = env("prod", "300000000003");

const API: DeployUnit = {
  name: "orders-api-infra",
  root: "domains/orders/projects/orders-api/infra",
  kind: "project",
  domain: "orders",
};
const WORKER: DeployUnit = {
  name: "invoice-worker-infra",
  root: "domains/billing/projects/invoice-worker/infra",
  kind: "project",
  domain: "billing",
  compute: { deploy: "microvm-512mb" },
};
const PIPELINES: DeployUnit = {
  name: "platform-pipelines",
  root: "platform/pipelines",
  kind: "pipelines",
};

const NOW = new Date("2026-12-21T12:00:00Z");
let counter = 0;

type Env = "arm-small" | "microvm-512mb" | "microvm-1gb";
const ENVIRONMENTS: Record<Env, { type: string; computeType: string }> = {
  "arm-small": { type: "ARM_CONTAINER", computeType: "BUILD_GENERAL1_SMALL" },
  "microvm-512mb": { type: "ARM_LAMBDA_MICROVM", computeType: "BUILD_MICROVM_BASE_512MB" },
  "microvm-1gb": { type: "ARM_LAMBDA_MICROVM", computeType: "BUILD_MICROVM_BASE_1GB" },
};

/** A finished build `hoursAgo` hours before NOW, of `seconds` seconds. */
function build(
  compute: Env,
  seconds: number,
  status = "SUCCEEDED",
  hoursAgo = 1,
  phase?: number,
): BuildInfo {
  const start = new Date(NOW.getTime() - hoursAgo * 3_600_000);
  counter += 1;
  return {
    id: `p:${counter}`,
    status,
    start,
    ...(status === "IN_PROGRESS" ? {} : { end: new Date(start.getTime() + seconds * 1000) }),
    ...ENVIRONMENTS[compute],
    ...(phase !== undefined ? { buildPhaseSeconds: phase } : {}),
    logLink: `https://logs/${counter}`,
  };
}

const step = (unit: DeployUnit, name: string): PipelineStep => ({
  unit,
  step: name,
  kind: name === "build" ? "build" : "deploy",
  project: projectName(unit.name, name),
});

const report = (
  unit: DeployUnit,
  name: string,
  actual: Env | null,
  builds: BuildInfo[],
): StepReport => stepReport(step(unit, name), DEFAULTS, actual, builds);

describe("pipelineSteps", () => {
  it("names the projects as platform/pipelines does", () => {
    expect(projectName("orders-api-infra", "deploy-staging")).toBe(
      "pipeline-orders-api-infra-deploy-staging",
    );
    expect(projectName("a.b@c", "build")).toBe("pipeline-a-b-c-build");
  });

  it("Build, then Deploy per environment, with Prepare where an approval comes first", () => {
    const steps = pipelineSteps([API, PIPELINES], [STAGING, PROD]);
    expect(steps.map((s) => `${s.project}:${s.kind}`)).toEqual([
      "pipeline-orders-api-infra-build:build",
      "pipeline-orders-api-infra-deploy-staging:deploy",
      "pipeline-orders-api-infra-prepare-prod:deploy",
      "pipeline-orders-api-infra-deploy-prod:deploy",
      "pipeline-platform-pipelines-build:build",
      "pipeline-platform-pipelines-deploy-devops:deploy",
    ]);
  });

  it("stops before a placeholder account, and honours approvalBefore", () => {
    const placeholder = env("prod", "333333333333");
    expect(pipelineSteps([API], [STAGING, placeholder]).map((s) => s.step)).toEqual([
      "build",
      "deploy-staging",
    ]);
    // Nor before an environment needing approval whose account lacks the change-set role.
    expect(
      pipelineSteps([API], [STAGING, { ...PROD, accountSetupVersion: 0 }]).map((s) => s.step),
    ).toEqual(["build", "deploy-staging"]);
    const gated = env("staging", "200000000002", true);
    expect(pipelineSteps([API], [gated, PROD]).map((s) => s.step)).toEqual([
      "build",
      "prepare-staging",
      "deploy-staging",
      "prepare-prod",
      "deploy-prod",
    ]);
  });
});

describe("stepReport", () => {
  it("counts the builds and measures the successful ones", () => {
    const r = report(API, "deploy-staging", "arm-small", [
      build("arm-small", 12, "SUCCEEDED", 1, 2),
      build("arm-small", 75, "SUCCEEDED", 2, 60),
      build("arm-small", 30, "SUCCEEDED", 3, 10),
      build("arm-small", 5, "FAILED", 4),
      build("arm-small", 0, "IN_PROGRESS", 0),
      build("arm-small", 20, "STOPPED", 5),
    ]);
    expect(r).toMatchObject({
      configured: "arm-small",
      configuredIn: "default",
      setting: "pipelines.compute.deploy in platform/config/environments.ts (default)",
      actual: "arm-small",
      mismatch: false,
      runs: 6,
      succeeded: 3,
      failed: 1,
      stopped: 1,
      inProgress: 1,
      medianSeconds: 30,
      maxSeconds: 75,
      medianBuildPhaseSeconds: 10,
      // 30 s on arm-small: one started minute.
      costPerRun: 0.0034,
      // Finished builds 12, 75, 30, 5, 20 s: 1 + 2 + 1 + 1 + 1 minutes.
      ec2Minutes: 6,
    });
    expect(r.windowCost).toBeCloseTo(6 * 0.0034, 10);
    expect(r.latestFailure?.compute).toBe("arm-small");
  });

  it("groups by the compute each build ran on, and prices each at its own", () => {
    const r = report(WORKER, "deploy-staging", "microvm-512mb", [
      build("microvm-512mb", 40),
      build("microvm-512mb", 50),
      build("arm-small", 75, "SUCCEEDED", 48),
    ]);
    expect(r.configuredIn).toBe("unit");
    expect(r.setting).toBe(
      "launchway.compute.deploy in domains/billing/projects/invoice-worker/infra/package.json",
    );
    expect(r.byCompute.map((g) => [g.compute, g.runs, g.medianSeconds])).toEqual([
      ["microvm-512mb", 2, 45],
      ["arm-small", 1, 75],
    ]);
    // The cost a run is the median on the compute it runs now (45 s → the 60 s minimum).
    expect(r.costPerRun).toBeCloseTo(60 * (0.25 * 0.0000332333 + 0.5 * 0.0000044), 10);
    expect(r.ec2Minutes).toBe(2);
    expect(r.windowCost).toBeCloseTo(2 * 60 * (0.25 * 0.0000332333 + 0.5 * 0.0000044) + 0.0068, 10);
  });

  it("flags a project that doesn't run what the repository chooses", () => {
    const r = report(WORKER, "deploy-staging", "arm-small", []);
    expect(r).toMatchObject({ configured: "microvm-512mb", actual: "arm-small", mismatch: true });
    expect(report(API, "build", null, []).mismatch).toBe(false);
  });
});

describe("suggest", () => {
  const rules = (steps: StepReport[], month = 10) =>
    suggest(steps, [API, WORKER, PIPELINES], month).map((s) => `${s.unit} ${s.step}: ${s.rule}`);

  it("rule 1: a short deploy on arm-small → microvm-512mb, naming the unit's line", () => {
    const short = report(API, "deploy-staging", "arm-small", [
      build("arm-small", 12),
      build("arm-small", 15),
      build("arm-small", 20),
    ]);
    const [suggestion] = suggest([short], [API], 10);
    expect(suggestion?.rule).toBe("deploy-to-microvm");
    expect(suggestion?.change).toBe(
      'set launchway.compute.deploy in domains/orders/projects/orders-api/infra/package.json to "microvm-512mb" (it applies to every Deploy and Prepare step of orders-api-infra)',
    );
    expect(suggestion?.message).toContain("billed as 1 minute ($0.0034 a run)");
    expect(suggestion?.message).toContain("about $0.0006 a run");
    expect(suggestion?.message).toContain("100 free EC2 minutes a month (10 used");
    // Past the free minutes, the free-tier caveat goes.
    expect(suggest([short], [API], 150)[0]?.message).not.toContain("free EC2 minutes");
  });

  it("rule 1 needs enough runs, a short median, arm-small, and agreement with the repository", () => {
    const three = (seconds: number) => [
      build("arm-small", seconds),
      build("arm-small", seconds),
      build("arm-small", seconds),
    ];
    expect(rules([report(API, "deploy-staging", "arm-small", three(130))])).toEqual([]);
    expect(rules([report(API, "deploy-staging", "arm-small", three(12).slice(0, 2))])).toEqual([]);
    expect(rules([report(API, "build", "arm-small", three(12))])).toEqual([]);
    // The repository already chooses MicroVM; the pipelines just aren't updated yet.
    expect(rules([report(WORKER, "deploy-staging", "arm-small", three(12))])).toEqual([]);
  });

  it("rule 2: a failure on MicroVM → its log, then the next size", () => {
    const failing = report(WORKER, "deploy-staging", "microvm-512mb", [
      build("microvm-512mb", 40, "FAILED"),
      build("microvm-512mb", 40),
    ]);
    const [suggestion] = suggest([failing], [WORKER], 0);
    expect(suggestion?.rule).toBe("microvm-failed");
    expect(suggestion?.message).toMatch(/1 of 2 runs on microvm-512mb failed/);
    expect(suggestion?.message).toContain("JavaScript heap out of memory");
    expect(suggestion?.message).toContain("https://logs/");
    expect(suggestion?.change).toBe(
      'set launchway.compute.deploy in domains/billing/projects/invoice-worker/infra/package.json to "microvm-1gb" (or "arm-small")',
    );
    // A failure on arm-small, before the switch, is not MicroVM's.
    const before = report(WORKER, "deploy-staging", "microvm-512mb", [
      build("microvm-512mb", 40),
      build("arm-small", 40, "FAILED", 48),
    ]);
    expect(rules([before])).toEqual([]);
  });

  it("rule 3: a long Build on arm-small → arm-medium, for information", () => {
    const long = (seconds: number, count = 3) =>
      report(
        API,
        "build",
        "arm-small",
        Array.from({ length: count }, () => build("arm-small", seconds)),
      );
    const [suggestion] = suggest([long(700)], [API], 0);
    expect(suggestion?.rule).toBe("build-to-arm-medium");
    expect(suggestion?.message).toContain("not a pipeline compute yet");
    // 700 s = 12 minutes on arm-small; 350 s = 6 minutes on medium.
    expect(suggestion?.message).toContain("$0.0408 a run");
    expect(suggestion?.message).toContain("about $0.0420 a run");
    expect(suggestion?.change).toMatch(/^none yet/);
    expect(rules([long(500)])).toEqual([]);
    expect(rules([long(700, 2)])).toEqual([]);
  });

  it("rule 4: MicroVM much slower than the same step on arm-small", () => {
    const steps = (micro: number, arm: number) =>
      report(WORKER, "deploy-staging", "microvm-512mb", [
        ...Array.from({ length: 3 }, () => build("microvm-512mb", micro)),
        ...Array.from({ length: 3 }, () => build("arm-small", arm, "SUCCEEDED", 72)),
      ]);
    expect(rules([steps(120, 60)])).toEqual([
      "invoice-worker-infra deploy-staging: microvm-slower",
    ]);
    // 1.5 times but only 20 s more: noise.
    expect(rules([steps(60, 40)])).toEqual([]);
    expect(rules([steps(70, 60)])).toEqual([]);
  });
});

describe("cliCodeBuild", () => {
  const raw = (id: string, start: string, seconds: number, status = "SUCCEEDED") => ({
    id,
    buildStatus: status,
    startTime: start,
    endTime: new Date(Date.parse(start) + seconds * 1000).toISOString(),
    environment: ENVIRONMENTS["arm-small"],
    phases: [
      { phaseType: "QUEUED", durationInSeconds: 1 },
      { phaseType: "BUILD", durationInSeconds: seconds - 5 },
      { phaseType: "COMPLETED", durationInSeconds: null },
    ],
    logs: { deepLink: `https://logs/${id}` },
  });

  it("reads timestamps as the CLI prints them", () => {
    const info = toBuildInfo({
      ...raw("p:1", "2026-12-21T12:08:43.778000-05:00", 49),
      startTime: Date.parse("2026-12-21T17:08:43.778Z") / 1000,
    });
    expect(info.start?.toISOString()).toBe("2026-12-21T17:08:43.778Z");
    expect(toBuildInfo(raw("p:1", "2026-12-21T12:08:43.778000-05:00", 49))).toMatchObject({
      start: new Date("2026-12-21T17:08:43.778Z"),
      buildPhaseSeconds: 44,
      type: "ARM_CONTAINER",
      logLink: "https://logs/p:1",
    });
  });

  it("pages through the build IDs until it reaches builds older than the window", async () => {
    const events: Events = [];
    const pages: Record<string, { ids: string[]; NextToken?: string }> = {
      first: { ids: ["p:3", "p:2"], NextToken: "T1" },
      T1: { ids: ["p:1", "p:0"], NextToken: "T2" },
    };
    const builds: Record<string, unknown> = {
      "p:3": raw("p:3", "2026-12-20T10:00:00Z", 60),
      "p:2": raw("p:2", "2026-12-10T10:00:00Z", 60, "FAILED"),
      "p:1": raw("p:1", "2026-11-25T10:00:00Z", 60),
      "p:0": raw("p:0", "2026-11-01T10:00:00Z", 60),
    };
    const runner = fakeRunner(events, (line) => {
      if (line.includes("list-builds-for-project")) {
        const token = /--starting-token (\S+)/.exec(line)?.[1] ?? "first";
        return { stdout: JSON.stringify(pages[token]) };
      }
      if (line.includes("batch-get-builds")) {
        const ids = line.split(" --ids ")[1]?.split(" --profile")[0]?.split(" ") ?? [];
        return { stdout: JSON.stringify({ builds: ids.map((id) => builds[id]) }) };
      }
      return undefined;
    });
    const reader = cliCodeBuild(runner, "devops-admin", "us-east-1");
    const found = await buildsSince(reader, "pipeline-x-build", new Date("2026-11-21T12:00:00Z"));
    expect(found.map((b) => b.id)).toEqual(["p:3", "p:2", "p:1"]);
    // The second page reached November 1st: no third page.
    expect(events.filter((e) => e.includes("list-builds-for-project"))).toEqual([
      "aws codebuild list-builds-for-project --project-name pipeline-x-build --sort-order DESCENDING --max-items 100 --profile devops-admin --region us-east-1 --output json",
      "aws codebuild list-builds-for-project --project-name pipeline-x-build --sort-order DESCENDING --max-items 100 --starting-token T1 --profile devops-admin --region us-east-1 --output json",
    ]);
    // Only read calls.
    expect(
      events.every((e) => /^aws codebuild (list-builds-for-project|batch-get-builds) /.test(e)),
    ).toBe(true);
  });

  it("splits project names into found and missing", async () => {
    const runner = fakeRunner([], () => ({
      stdout: JSON.stringify({
        projects: [{ name: "a", environment: ENVIRONMENTS["microvm-512mb"] }],
        projectsNotFound: ["b"],
      }),
    }));
    expect(await cliCodeBuild(runner, "p", "us-east-1").projects(["a", "b"])).toEqual({
      found: [{ name: "a", type: "ARM_LAMBDA_MICROVM", computeType: "BUILD_MICROVM_BASE_512MB" }],
      missing: ["b"],
    });
  });

  it("explains an expired sign-in and a missing permission", async () => {
    const expired = cliCodeBuild(
      fakeRunner([], () => EXPIRED),
      "devops-admin",
      "us-east-1",
    );
    await expect(expired.projects(["a"])).rejects.toThrow(
      "the AWS sign-in for profile devops-admin has expired or is missing. Fix: run `aws sso login --profile devops-admin`, then run this again.",
    );
    const denied = cliCodeBuild(
      fakeRunner([], () => ({
        status: 254,
        stderr:
          "An error occurred (AccessDeniedException) when calling the BatchGetBuilds operation: User is not authorized to perform: codebuild:BatchGetBuilds",
      })),
      "devops-admin",
      "us-east-1",
    );
    await expect(denied.builds(["p:1"])).rejects.toThrow(
      /profile devops-admin may not call codebuild:batch-get-builds in the devops account/,
    );
  });
});

describe("computeCommand", () => {
  const REAL: DevopsAccount = {
    ...configDevops,
    account: "123456789012",
    budget: { monthlyUsd: 20, email: "billing@company.test" },
    alertEmail: "alerts@company.test",
  };
  const PLACEHOLDER: DevopsAccount = { ...REAL, account: "111111111111" };

  function context(
    reply: (line: string) => Reply,
    devopsAccount: DevopsAccount = REAL,
  ): { ctx: ComputeContext; events: Events } {
    const events: Events = [];
    const dir = mkdtempSync(path.join(tmpdir(), "release-compute-"));
    temps.push(dir);
    const configPath = path.join(dir, "config");
    writeFileSync(
      configPath,
      `[profile devops-admin]\nsso_session = company\nsso_account_id = ${devopsAccount.account}\nsso_role_name = AdministratorAccess\n`,
    );
    const runner = fakeRunner(events, reply);
    return {
      events,
      ctx: {
        runner,
        prompter: fakePrompter(events),
        devops: devopsAccount,
        environments: [STAGING, PROD],
        defaults: DEFAULTS,
        units: [API, WORKER],
        configPath,
        choicesPath: path.join(dir, "profiles.local.json"),
        makeReader: (region, profile) => cliCodeBuild(runner, profile, region),
        now: () => NOW,
        log: (line) => events.push(`log: ${line}`),
      },
    };
  }

  /** The devops account's CodeBuild: four projects of the eight exist (no prod yet); the worker deploys on MicroVM. */
  function codebuild(line: string): Reply {
    if (line.startsWith("aws sts")) return identity(REAL.account);
    if (line.includes("batch-get-projects")) {
      return {
        stdout: JSON.stringify({
          projects: [
            { name: "pipeline-orders-api-infra-build", environment: ENVIRONMENTS["arm-small"] },
            {
              name: "pipeline-orders-api-infra-deploy-staging",
              environment: ENVIRONMENTS["arm-small"],
            },
            { name: "pipeline-invoice-worker-infra-build", environment: ENVIRONMENTS["arm-small"] },
            {
              name: "pipeline-invoice-worker-infra-deploy-staging",
              environment: ENVIRONMENTS["microvm-512mb"],
            },
          ],
          projectsNotFound: [
            "pipeline-orders-api-infra-prepare-prod",
            "pipeline-orders-api-infra-deploy-prod",
            "pipeline-invoice-worker-infra-prepare-prod",
            "pipeline-invoice-worker-infra-deploy-prod",
          ],
        }),
      };
    }
    const project = /--project-name (\S+)/.exec(line)?.[1];
    if (project !== undefined) {
      return { stdout: JSON.stringify({ ids: [1, 2, 3].map((n) => `${project}:${n}`) }) };
    }
    if (line.includes("batch-get-builds")) {
      const ids = line.split(" --ids ")[1]?.split(" --profile")[0]?.split(" ") ?? [];
      return {
        stdout: JSON.stringify({
          builds: ids.map((id, i) => {
            const micro = id.includes("invoice-worker-infra-deploy");
            const start = new Date(NOW.getTime() - (i + 1) * 3_600_000);
            const seconds = micro ? 49 : id.includes("deploy") ? 12 : 58;
            return {
              id,
              buildStatus: "SUCCEEDED",
              startTime: start.toISOString(),
              endTime: new Date(start.getTime() + seconds * 1000).toISOString(),
              environment: micro ? ENVIRONMENTS["microvm-512mb"] : ENVIRONMENTS["arm-small"],
              phases: [{ phaseType: "BUILD", durationInSeconds: seconds - 10 }],
            };
          }),
        }),
      };
    }
    return undefined;
  }

  it("refuses with a clear message while the devops account is a placeholder", async () => {
    const { ctx, events } = context(() => undefined, PLACEHOLDER);
    await expect(computeCommand({}, ctx)).rejects.toThrow(/still a placeholder[\s\S]*111111111111/);
    expect(events).toEqual([]);
  });

  it("an expired SSO sign-in says to run aws sso login with the profile", async () => {
    const { ctx } = context((line) => (line.startsWith("aws sts") ? EXPIRED : undefined));
    await expect(computeCommand({}, ctx)).rejects.toThrow(/aws sso login --profile devops-admin/);
  });

  it("prints the table, totals, suggestions and notes, calling only read APIs", async () => {
    const { ctx, events } = context(codebuild);
    const text = await computeCommand({ days: 7 }, ctx);
    expect(text).toContain("Pipeline compute, last 7 days (2026-12-14 to 2026-12-21), us-east-1");
    expect(text).toMatch(
      /invoice-worker-infra +deploy-staging +microvm-512mb \(unit\) +microvm-512mb +3 +3 +0 +49s/,
    );
    expect(text).toMatch(/orders-api-infra +prepare-prod +arm-small \(default\) +no project/);
    expect(text).toContain(
      "EC2 minutes billed in the window: 9; 9 of 100 free this calendar month",
    );
    expect(text).toContain(
      'Change: set launchway.compute.deploy in domains/orders/projects/orders-api/infra/package.json to "microvm-512mb"',
    );
    expect(text).toContain("No CodeBuild project yet for: pipeline-orders-api-infra-prepare-prod");
    expect(text).toContain("burst above it");
    const calls = events.filter((e) => e.startsWith("aws "));
    expect(
      calls.every((e) =>
        /^aws (sts get-caller-identity|codebuild (batch-get-projects|list-builds-for-project|batch-get-builds)) /.test(
          e,
        ),
      ),
    ).toBe(true);
  });

  it("--json gives the same data", async () => {
    const { ctx } = context(codebuild);
    const json = JSON.parse(await computeCommand({ json: true }, ctx)) as ComputeReport;
    expect(json.days).toBe(30);
    expect(json.steps).toHaveLength(8);
    expect(json.totals.ec2Minutes).toBe(9);
    expect(json.prices).toMatchObject({ region: "us-east-1", armSmallPerMinute: 0.0034 });
    expect(json.suggestions.map((s) => s.rule)).toEqual(["deploy-to-microvm"]);
  });

  it("says when the devops region is not the one the prices are for", async () => {
    const { ctx } = context(codebuild, { ...REAL, region: "eu-west-1" });
    expect(await computeCommand({}, ctx)).toContain(
      "The devops account is in eu-west-1, but the prices are those of us-east-1",
    );
  });
});

describe("helpers", () => {
  it("formats durations and validates --days", () => {
    expect(formatSeconds(undefined)).toBe("-");
    expect(formatSeconds(42.4)).toBe("42s");
    expect(formatSeconds(65)).toBe("1m05s");
    expect(parseDays(undefined)).toBe(30);
    expect(parseDays("7")).toBe(7);
    expect(() => parseDays("0")).toThrow(/whole number from 1 to 365/);
    expect(() => parseDays("1.5")).toThrow(/whole number/);
  });

  it("renders a report with no suggestions", () => {
    const empty: ComputeReport = {
      days: 30,
      since: "2026-11-21T12:00:00.000Z",
      until: "2026-12-21T12:00:00.000Z",
      region: "us-east-1",
      prices: {
        asOf: "December 2026",
        source: "",
        region: "us-east-1",
        armSmallPerMinute: 0.0034,
        armMediumPerMinute: 0.007,
        microVmPerVcpuSecond: 0,
        microVmPerGbSecond: 0,
        microVmMinimumSeconds: 60,
        ec2FreeMinutesPerMonth: 100,
      },
      steps: [],
      totals: {
        cost: 0,
        ec2Minutes: 0,
        ec2MinutesThisMonth: 0,
        monthComplete: true,
        ec2FreeMinutesPerMonth: 100,
      },
      suggestions: [],
      notes: [],
    };
    expect(renderCompute(empty)).toContain(
      "Suggestions: none; the numbers don't justify a change.",
    );
  });
});
