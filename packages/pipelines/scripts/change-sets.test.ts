import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { buildSpec } from "../src/buildspecs.ts";
import {
  type AssemblyStack,
  alignTerminationProtection,
  assemblyStacks,
  awsCloudFormation,
  belongsToExecution,
  CAPABILITIES,
  CHANGE_SET_ROLE_HINT,
  type ChangeSetDescription,
  type ChangeSetWriter,
  type ChangeSummary,
  CLOUDFORMATION_CHANGE_SET_NAME,
  type CloudFormation,
  type CreateChangeSetInput,
  changeSetInput,
  changeSetName,
  createChangeSets,
  type Described,
  deployedSoFar,
  encodeSummary,
  executeArgs,
  executedCleanly,
  executionFailed,
  formatChangeSetIds,
  inspectStacks,
  isNewStack,
  isRisky,
  orderedStacks,
  parseChangeSetIds,
  planExecution,
  prepare,
  publishArgs,
  type ResourceChangeDescription,
  readBuildInfo,
  refuseProtectionOff,
  renderSummary,
  roleVariable,
  type StackDescription,
  summarize,
  summarizeStack,
  templateUrl,
  terminationProtection,
  totals,
  withAssumeRole,
} from "./change-sets.ts";
import { STEP_SCRIPTS } from "./copy-steps.ts";

const EXECUTION = "0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b";
const BUILD_NUMBER = "7";
const CHANGE_SET = `launchway-${EXECUTION}-${BUILD_NUMBER}`;

/** A change set ID (ARN) per stack, as CloudFormation gives them: the last part is unique. */
function idOf(stackName: string, name = CHANGE_SET, salt = 0): string {
  let hash = salt;
  for (const c of stackName) hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
  const hex = hash.toString(16).padStart(12, "0").slice(-12);
  return `arn:aws:cloudformation:us-east-1:444444444444:changeSet/${name}/00000000-0000-4000-8000-${hex}`;
}

/** The IDs Prepare exported for these stacks: the ones `fakeCfn` gives. */
function approvedFor(stacks: readonly { stackName: string }[]): Map<string, string> {
  return new Map(stacks.map((s) => [s.stackName, idOf(s.stackName)]));
}

const NO_CHANGES: ChangeSetDescription = {
  Status: "FAILED",
  ExecutionStatus: "UNAVAILABLE",
  StatusReason:
    "The submitted information didn't contain changes. Submit different information to create a change set.",
};

function ready(...changes: ResourceChangeDescription[]): ChangeSetDescription {
  return {
    ChangeSetName: CHANGE_SET,
    Status: "CREATE_COMPLETE",
    ExecutionStatus: "AVAILABLE",
    Changes: changes.map((ResourceChange) => ({ Type: "Resource", ResourceChange })),
  };
}

/**
 * CloudFormation answering from a map of stack name → description; each change set has the ID
 * `idOf(stack name)` unless its description gives another.
 */
function fakeCfn(byStack: Record<string, Described>, calls: string[] = []): CloudFormation {
  return {
    describeChangeSet(stackName, name) {
      calls.push(`${stackName}/${name}`);
      const described = byStack[stackName] ?? "not-found";
      return described === "not-found" ? described : { ChangeSetId: idOf(stackName), ...described };
    },
  };
}

/** `planExecution` with the IDs Prepare would have exported for these stacks. */
function plan(cfn: CloudFormation, stacks: readonly { id: string; stackName: string }[]) {
  return planExecution(cfn, stacks, CHANGE_SET, approvedFor(stacks));
}

function decode(encoded: string): ChangeSummary {
  return JSON.parse(gunzipSync(Buffer.from(encoded, "base64")).toString("utf8")) as ChangeSummary;
}

const TARGET = {
  unit: "orders-api-infra",
  commit: "a".repeat(40),
  environment: "prod",
  account: "444444444444",
  region: "us-east-1",
};

describe("change set name", () => {
  it("is launchway-<execution ID>-<build number>, unique per Prepare attempt", () => {
    expect(changeSetName(EXECUTION, BUILD_NUMBER)).toBe(CHANGE_SET);
    expect(changeSetName(EXECUTION, "8")).not.toBe(CHANGE_SET);
    // The longest name is a valid CloudFormation name, well within 128 characters.
    const longest = changeSetName(EXECUTION, "9999999999");
    expect(longest).toHaveLength(57);
    expect(CLOUDFORMATION_CHANGE_SET_NAME.test(longest)).toBe(true);
  });

  it("refuses anything but an execution ID and a build number, such as an unset variable", () => {
    expect(() => changeSetName("", BUILD_NUMBER)).toThrow(/not a pipeline execution ID/);
    expect(() => changeSetName("#{codepipeline.PipelineExecutionId}", BUILD_NUMBER)).toThrow();
    for (const bad of ["", "0", "07", "1.5", "$CODEBUILD_BUILD_NUMBER", "12345678901"]) {
      expect(() => changeSetName(EXECUTION, bad), bad).toThrow(/not a CodeBuild build number/);
    }
  });

  it("belongs to the execution it was made for, and no other", () => {
    expect(belongsToExecution(CHANGE_SET, EXECUTION)).toBe(true);
    expect(belongsToExecution(`launchway-${EXECUTION}`, EXECUTION)).toBe(false);
    expect(belongsToExecution(CHANGE_SET, "1f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b")).toBe(false);
    expect(belongsToExecution(`${CHANGE_SET}x`, EXECUTION)).toBe(false);
    expect(belongsToExecution(CHANGE_SET, "")).toBe(false);
  });
});

describe("orderedStacks", () => {
  it("puts each stack after the stacks it depends on, with its CloudFormation name", () => {
    const env = "aws://444444444444/us-east-1";
    const manifest = JSON.stringify({
      artifacts: {
        api: {
          type: "aws:cloudformation:stack",
          environment: env,
          dependencies: ["api.assets", "data"],
          properties: { stackName: "orders-api-prod" },
        },
        "api.assets": { type: "cdk:asset-manifest", environment: env },
        data: { type: "aws:cloudformation:stack", environment: env, properties: {} },
        other: { type: "aws:cloudformation:stack", environment: "aws://300000000003/eu-west-1" },
      },
    });
    expect(orderedStacks(manifest, "444444444444", "us-east-1")).toEqual([
      { id: "data", stackName: "data" },
      { id: "api", stackName: "orders-api-prod" },
    ]);
  });
});

describe("summarize", () => {
  it("lists every change of every stack, and stacks without changes", () => {
    const cfn = fakeCfn({
      "orders-api-prod": ready(
        { Action: "Add", LogicalResourceId: "Queue", ResourceType: "AWS::SQS::Queue" },
        {
          Action: "Modify",
          LogicalResourceId: "Table",
          ResourceType: "AWS::DynamoDB::Table",
          Replacement: "True",
          PhysicalResourceId: "orders",
        },
        {
          Action: "Modify",
          LogicalResourceId: "Fn",
          ResourceType: "AWS::Lambda::Function",
          Replacement: "False",
        },
        {
          Action: "Remove",
          LogicalResourceId: "Old",
          ResourceType: "AWS::SNS::Topic",
          PolicyAction: "Delete",
        },
      ),
      "orders-data-prod": NO_CHANGES,
    });
    const summary = summarize(
      cfn,
      [
        { id: "data", stackName: "orders-data-prod" },
        { id: "api", stackName: "orders-api-prod" },
      ],
      TARGET,
      CHANGE_SET,
      new Date("2026-12-21T10:00:00Z"),
    );
    expect(summary).toEqual(
      expect.objectContaining({
        version: 2,
        changeSet: CHANGE_SET,
        preparedAt: "2026-12-21T10:00:00.000Z",
        ...TARGET,
      }),
    );
    const [data, api] = summary.stacks;
    expect(data).toEqual(
      expect.objectContaining({
        status: "no-changes",
        changes: [],
        changeSetId: idOf("orders-data-prod"),
      }),
    );
    expect(api).toEqual(
      expect.objectContaining({
        stack: "api",
        changeSetId: idOf("orders-api-prod"),
        status: "changes",
        counts: { Add: 1, Modify: 2, Remove: 1 },
        replacements: 1,
        removals: 1,
        omitted: 0,
      }),
    );
    expect(api?.changes[1]).toEqual({
      action: "Modify",
      logicalId: "Table",
      type: "AWS::DynamoDB::Table",
      replacement: "True",
      physicalId: "orders",
    });
    expect(totals(summary.stacks)).toBe("1 to add, 2 to modify (1 replacement), 1 to remove");
    const log = renderSummary(summary);
    expect(log).toContain("orders-data-prod: no changes");
    expect(log).toMatch(/! Modify {3}Table \(AWS::DynamoDB::Table\) REPLACEMENT/);
    expect(log).toMatch(/! Remove {3}Old \(AWS::SNS::Topic\) policy Delete/);
    expect(log).toMatch(/ {3}Add {6}Queue/);
    // What Deploy gets: each stack's summarized change set ID.
    expect(formatChangeSetIds(summary.stacks)).toBe(
      `orders-data-prod=${idOf("orders-data-prod")} orders-api-prod=${idOf("orders-api-prod")}`,
    );
  });

  it("marks a change to a nested stack as risky: its own changes are not listed", () => {
    const nested = { action: "Modify", logicalId: "Inner", type: "AWS::CloudFormation::Stack" };
    expect(isRisky(nested)).toBe(true);
    expect(isRisky({ ...nested, action: "Add" })).toBe(false);
    const summary = summarize(
      fakeCfn({
        s: ready({
          Action: "Modify",
          LogicalResourceId: "Inner",
          ResourceType: "AWS::CloudFormation::Stack",
          Replacement: "False",
        }),
      }),
      [{ id: "s", stackName: "s" }],
      TARGET,
      CHANGE_SET,
      new Date(0),
    );
    expect(renderSummary(summary)).toMatch(
      /! Modify {3}Inner \(AWS::CloudFormation::Stack\) NESTED STACK: its own changes are not listed here/,
    );
  });

  it("fails when a change set is missing, has no ID or is not ready, so nothing unknown is approved", () => {
    expect(() => summarizeStack("a", "a", CHANGE_SET, "not-found")).toThrow(/has no change set/);
    expect(() => summarizeStack("a", "a", CHANGE_SET, ready())).toThrow(/has no ID/);
    expect(() =>
      summarizeStack("a", "a", CHANGE_SET, {
        ChangeSetId: idOf("a"),
        Status: "FAILED",
        ExecutionStatus: "UNAVAILABLE",
        StatusReason: "boom",
      }),
    ).toThrow(/FAILED\/UNAVAILABLE \(boom\)/);
  });

  it("says 'no changes' when nothing changes", () => {
    expect(
      totals([summarizeStack("a", "a", CHANGE_SET, { ...NO_CHANGES, ChangeSetId: idOf("a") })]),
    ).toBe("no changes");
  });
});

describe("encodeSummary", () => {
  const many = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      Action: "Add",
      LogicalResourceId: `Resource${i}${"x".repeat(i % 7)}${(i * 7919).toString(36)}`,
      ResourceType: `AWS::Service${i % 50}::Thing${i}`,
    }));

  it("fits everything when it can", () => {
    const summary = summarize(
      fakeCfn({
        s: ready({ Action: "Add", LogicalResourceId: "A", ResourceType: "AWS::S3::Bucket" }),
      }),
      [{ id: "s", stackName: "s" }],
      TARGET,
      CHANGE_SET,
      new Date(0),
    );
    expect(decode(encodeSummary(summary))).toEqual(summary);
  });

  it("keeps replacements and removals and counts the rest when the list is too long", () => {
    const summary = summarize(
      fakeCfn({
        s: ready(...many(4000), {
          Action: "Remove",
          LogicalResourceId: "Gone",
          ResourceType: "AWS::RDS::DBInstance",
        }),
      }),
      [{ id: "s", stackName: "s" }],
      TARGET,
      CHANGE_SET,
      new Date(0),
    );
    const encoded = encodeSummary(summary, 20_000);
    expect(encoded.length).toBeLessThanOrEqual(20_000);
    const stack = decode(encoded).stacks[0];
    expect(stack?.changes.map((c) => c.logicalId)).toEqual(["Gone"]);
    expect(stack?.omitted).toBe(4000);
    expect(stack?.counts).toEqual({ Add: 4000, Remove: 1 });
  });

  it("keeps only the counts when even the risky changes don't fit", () => {
    const removals = many(4000).map((c) => ({ ...c, Action: "Remove" }));
    const summary = summarize(
      fakeCfn({ s: ready(...removals) }),
      [{ id: "s", stackName: "s" }],
      TARGET,
      CHANGE_SET,
      new Date(0),
    );
    const stack = decode(encodeSummary(summary, 20_000)).stacks[0];
    expect(stack?.changes).toEqual([]);
    expect(stack?.omitted).toBe(4000);
    expect(stack?.removals).toBe(4000);
  });
});

describe("planExecution", () => {
  const stacks = [
    { id: "data", stackName: "orders-data-prod" },
    { id: "api", stackName: "orders-api-prod" },
  ];

  it("executes stacks with changes and skips stacks without, in order", () => {
    const calls: string[] = [];
    const steps = plan(
      fakeCfn(
        { "orders-data-prod": NO_CHANGES, "orders-api-prod": ready({ Action: "Add" }) },
        calls,
      ),
      stacks,
    );
    expect(steps).toEqual([
      {
        stack: "data",
        stackName: "orders-data-prod",
        run: "skip",
        reason: "no-changes",
        why: "no changes were prepared",
      },
      {
        stack: "api",
        stackName: "orders-api-prod",
        run: "execute",
        changeSetId: idOf("orders-api-prod"),
      },
    ]);
    expect(calls).toEqual([`orders-data-prod/${CHANGE_SET}`, `orders-api-prod/${CHANGE_SET}`]);
  });

  it("refuses before deploying anything when a change set is missing or out of date", () => {
    const cfn = fakeCfn({
      "orders-data-prod": ready({ Action: "Add" }),
      "orders-api-prod": { Status: "CREATE_COMPLETE", ExecutionStatus: "OBSOLETE" },
    });
    expect(() => plan(cfn, [...stacks, { id: "x", stackName: "orders-x-prod" }])).toThrow(
      new RegExp(
        [
          "the approved change sets can't be deployed:",
          `- orders-api-prod: the change set ${CHANGE_SET} is CREATE_COMPLETE/OBSOLETE`,
          `- orders-x-prod: there is no change set ${CHANGE_SET}`,
          "This attempt deployed nothing\\. To deploy this commit[\\s\\S]*Retry all actions",
        ].join("[\\s\\S]*"),
      ),
    );
  });

  it("refuses a change set whose execution failed or is still running", () => {
    for (const status of ["EXECUTE_FAILED", "EXECUTE_IN_PROGRESS"] as const) {
      expect(() =>
        plan(fakeCfn({ s: { Status: "CREATE_COMPLETE", ExecutionStatus: status } }), [
          { id: "s", stackName: "s" },
        ]),
      ).toThrow(new RegExp(`${status}[\\s\\S]*This attempt deployed nothing\\.`));
    }
  });

  it("resumes a deploy that stopped half-way: a stack this run already executed is skipped", () => {
    const executed = { ...ready({ Action: "Add" }), ExecutionStatus: "EXECUTE_COMPLETE" };
    const steps = plan(
      fakeCfn({ "orders-data-prod": executed, "orders-api-prod": ready({ Action: "Add" }) }),
      stacks,
    );
    expect(steps).toEqual([
      {
        stack: "data",
        stackName: "orders-data-prod",
        run: "skip",
        reason: "deployed",
        why: `an earlier attempt of this run already executed ${CHANGE_SET}`,
      },
      {
        stack: "api",
        stackName: "orders-api-prod",
        run: "execute",
        changeSetId: idOf("orders-api-prod"),
      },
    ]);
  });

  it("never says nothing was deployed when an earlier attempt deployed a stack", () => {
    const executed = { ...ready({ Action: "Add" }), ExecutionStatus: "EXECUTE_COMPLETE" };
    let message = "";
    try {
      plan(
        fakeCfn({
          "orders-data-prod": executed,
          "orders-api-prod": { ...ready({ Action: "Add" }), ExecutionStatus: "EXECUTE_FAILED" },
        }),
        stacks,
      );
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("orders-api-prod: the change set");
    expect(message).toContain(
      "This attempt deployed nothing. Already deployed by an earlier attempt of this run: orders-data-prod.",
    );
    expect(message).not.toMatch(/Nothing was deployed/);
  });

  it("when a stack fails, says what this and earlier attempts deployed and what is left", () => {
    const steps = plan(
      fakeCfn({
        a: { ...ready({ Action: "Add" }), ExecutionStatus: "EXECUTE_COMPLETE" },
        b: ready({ Action: "Add" }),
        c: ready({ Action: "Add" }),
        d: NO_CHANGES,
        e: ready({ Action: "Add" }),
      }),
      ["a", "b", "c", "d", "e"].map((id) => ({ id, stackName: id })),
    );
    const message = executionFailed(steps, ["b"], "c", CHANGE_SET);
    expect(message).toContain(`c: executing ${CHANGE_SET} failed`);
    expect(message).toContain(
      "This attempt deployed: b. Already deployed by an earlier attempt of this run: a.",
    );
    expect(message).toContain("Not deployed yet: e.");
    expect(message).toContain('"Retry failed actions" resumes');
    expect(deployedSoFar([], [])).toBe("This attempt deployed nothing.");
  });

  it("executes with the CDK CLI's execute-change-set method, one stack at a time, by change set ID", () => {
    const id = idOf("orders-api-prod");
    expect(executeArgs("aws-cdk/bin/cdk", "cdk.out", "api", id).join(" ")).toBe(
      `aws-cdk/bin/cdk deploy --app cdk.out --method=execute-change-set --change-set-name ${id} --require-approval never --ci --no-notices --progress events api`,
    );
  });

  it("refuses a change set whose ID isn't the one summarized and approved, executing nothing", () => {
    // Another change set now has the approved one's name (say another unit's Prepare made it).
    const swapped = {
      ...ready({ Action: "Add" }),
      ChangeSetId: idOf("orders-api-prod", CHANGE_SET, 1),
    };
    let message = "";
    try {
      planExecution(
        fakeCfn({ "orders-data-prod": ready({ Action: "Add" }), "orders-api-prod": swapped }),
        stacks,
        CHANGE_SET,
        approvedFor(stacks),
      );
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain(
      `orders-api-prod: the change set ${CHANGE_SET} is ${idOf("orders-api-prod", CHANGE_SET, 1)}, not ${idOf("orders-api-prod")}, the one that was summarized and approved.`,
    );
    expect(message).toContain("This attempt deployed nothing.");
    // Even a stack without changes must be the approved change set.
    expect(() =>
      planExecution(
        fakeCfn({ s: { ...NO_CHANGES, ChangeSetId: idOf("s", CHANGE_SET, 2) } }),
        [{ id: "s", stackName: "s" }],
        CHANGE_SET,
        approvedFor([{ stackName: "s" }]),
      ),
    ).toThrow(/not .*the one that was summarized and approved/);
  });

  it("refuses when Prepare exported no ID for a stack, or IDs for stacks it doesn't deploy", () => {
    const cfn = fakeCfn({
      "orders-data-prod": ready({ Action: "Add" }),
      "orders-api-prod": ready(),
    });
    expect(() =>
      planExecution(cfn, stacks, CHANGE_SET, approvedFor([{ stackName: "orders-data-prod" }])),
    ).toThrow(/orders-api-prod: Prepare exported no change set ID for it/);
    expect(() =>
      planExecution(
        cfn,
        stacks,
        CHANGE_SET,
        approvedFor([...stacks, { stackName: "orders-other-prod" }]),
      ),
    ).toThrow(/change sets for stacks this environment doesn't have: orders-other-prod/);
  });

  it("reads the IDs Prepare exported, and nothing else", () => {
    const text = `orders-data-prod=${idOf("orders-data-prod")} orders-api-prod=${idOf("orders-api-prod")}`;
    expect(parseChangeSetIds(text)).toEqual(approvedFor(stacks));
    expect(parseChangeSetIds("")).toEqual(new Map());
    for (const bad of [
      "orders-data-prod",
      `orders-data-prod=${CHANGE_SET}`,
      "orders-data-prod=arn:aws:iam::444444444444:role/x",
      `a=${idOf("a")} a=${idOf("a")}`,
      `a=${idOf("a")};rm`,
    ]) {
      expect(() => parseChangeSetIds(bad), bad).toThrow(/CHANGE_SET_IDS is not a list/);
    }
  });
});

describe("termination protection after the approval", () => {
  it("is read from the cloud assembly, off when unset", () => {
    expect(terminationProtection(MANIFEST)).toEqual(
      new Map([
        ["orders-api-prod", true],
        ["orders-data-prod", false],
        ["orders-api-staging", false],
      ]),
    );
  });

  const protectionCfn = (calls: string[]) => ({
    describeChangeSet: () => "not-found" as const,
    describeStack: (name: string) => {
      calls.push(`describe ${name}`);
      if (name === "new") return "not-found" as const;
      return { StackStatus: "UPDATE_COMPLETE", EnableTerminationProtection: name.startsWith("on") };
    },
    updateTerminationProtection: (name: string, enable: boolean) => {
      calls.push(`update ${name} ${enable}`);
    },
  });

  it("is turned on for a stack without changes, and never turned off", () => {
    const calls: string[] = [];
    const cfn = protectionCfn(calls);
    alignTerminationProtection(cfn, "off", true);
    alignTerminationProtection(cfn, "on", true);
    alignTerminationProtection(cfn, "on", false);
    alignTerminationProtection(cfn, "off", false);
    expect(calls).toEqual(["describe off", "update off true", "describe on"]);
  });

  it("stops the deploy, before anything runs, when the code would turn protection off", () => {
    const calls: string[] = [];
    const cfn = protectionCfn(calls);
    const steps = [
      { stack: "a", stackName: "on-a", run: "execute", changeSetId: "id-a" },
      { stack: "b", stackName: "on-b", run: "skip", reason: "no-changes", why: "" },
      { stack: "c", stackName: "off-c", run: "execute", changeSetId: "id-c" },
      { stack: "d", stackName: "new", run: "execute", changeSetId: "id-d" },
      { stack: "e", stackName: "on-e", run: "skip", reason: "deployed", why: "" },
    ] as const;
    const wanted = new Map([
      ["on-a", false],
      ["on-b", false],
      ["off-c", false],
      ["new", false],
      ["on-e", false],
    ]);
    expect(() => refuseProtectionOff(cfn, steps, wanted)).toThrow(
      /turns termination protection off for on-a, on-b, which the approval didn't show\. Nothing was executed/,
    );
    expect(calls.some((c) => c.startsWith("update"))).toBe(false);
    expect(calls).not.toContain("describe on-e");
  });

  it("lets the deploy go on when protection stays on or is only turned on", () => {
    const cfn = protectionCfn([]);
    const steps = [
      { stack: "a", stackName: "on-a", run: "execute", changeSetId: "id-a" },
      { stack: "c", stackName: "off-c", run: "execute", changeSetId: "id-c" },
    ] as const;
    expect(() =>
      refuseProtectionOff(
        cfn,
        steps,
        new Map([
          ["on-a", true],
          ["off-c", true],
        ]),
      ),
    ).not.toThrow();
  });
});

describe("executedCleanly", () => {
  const cfn = (execution: string, stackStatus: string | "missing") => ({
    describeChangeSet: () => ({ ExecutionStatus: execution }) as never,
    describeStack: () =>
      stackStatus === "missing" ? ("not-found" as const) : { StackStatus: stackStatus },
    updateTerminationProtection: () => {},
  });

  it("counts a change set CloudFormation executed, on a complete stack, as deployed", () => {
    expect(executedCleanly(cfn("EXECUTE_COMPLETE", "CREATE_COMPLETE"), "s", "id")).toBe(true);
    expect(executedCleanly(cfn("EXECUTE_COMPLETE", "UPDATE_COMPLETE"), "s", "id")).toBe(true);
  });

  it("doesn't when the execution failed or the stack rolled back", () => {
    expect(executedCleanly(cfn("EXECUTE_FAILED", "UPDATE_ROLLBACK_COMPLETE"), "s", "id")).toBe(
      false,
    );
    expect(executedCleanly(cfn("EXECUTE_COMPLETE", "UPDATE_ROLLBACK_COMPLETE"), "s", "id")).toBe(
      false,
    );
    expect(executedCleanly(cfn("AVAILABLE", "CREATE_COMPLETE"), "s", "id")).toBe(false);
    expect(executedCleanly(cfn("EXECUTE_COMPLETE", "missing"), "s", "id")).toBe(false);
  });
});

describe("awsCloudFormation", () => {
  const ROLE = "arn:aws:iam::444444444444:role/cdk-hnb659fds-deploy-role-444444444444-us-east-1";
  const credentials = {
    status: 0,
    stderr: "",
    stdout: JSON.stringify({
      Credentials: { AccessKeyId: "ASIAFAKE", SecretAccessKey: "fake", SessionToken: "fake" },
    }),
  };

  it("assumes the deploy role once and reads every page of a change set with it", () => {
    const calls: { line: string; key?: string }[] = [];
    const cfn = awsCloudFormation(ROLE, "us-east-1", (command, args, env) => {
      const line = [command, ...args].join(" ");
      calls.push({ line, ...(env?.AWS_ACCESS_KEY_ID ? { key: env.AWS_ACCESS_KEY_ID } : {}) });
      if (args[0] === "sts") return credentials;
      const page2 = args.includes("--next-token");
      return {
        status: 0,
        stderr: "",
        stdout: JSON.stringify({
          Status: "CREATE_COMPLETE",
          ExecutionStatus: "AVAILABLE",
          Changes: [{ ResourceChange: { LogicalResourceId: page2 ? "B" : "A" } }],
          ...(page2 ? {} : { NextToken: "t1" }),
        }),
      };
    });
    const described = cfn.describeChangeSet("s", CHANGE_SET) as ChangeSetDescription;
    expect(described.Changes?.map((c) => c.ResourceChange?.LogicalResourceId)).toEqual(["A", "B"]);
    expect(calls[0]?.line).toBe(
      `aws sts assume-role --role-arn ${ROLE} --role-session-name launchway-change-sets --output json`,
    );
    expect(calls.slice(1).map((c) => [c.line, c.key])).toEqual([
      [
        `aws cloudformation describe-change-set --stack-name s --change-set-name ${CHANGE_SET} --output json`,
        "ASIAFAKE",
      ],
      [
        `aws cloudformation describe-change-set --stack-name s --change-set-name ${CHANGE_SET} --output json --next-token t1`,
        "ASIAFAKE",
      ],
    ]);
  });

  it("reports a missing change set or stack as not found, and other errors as errors", () => {
    let stderr =
      "An error occurred (ChangeSetNotFound) when calling the DescribeChangeSet operation";
    const cfn = awsCloudFormation(ROLE, "us-east-1", (_c, args) =>
      args[0] === "sts" ? credentials : { status: 254, stdout: "", stderr },
    );
    expect(cfn.describeChangeSet("s", CHANGE_SET)).toBe("not-found");
    stderr = "An error occurred (ValidationError): Stack [s] does not exist";
    expect(cfn.describeChangeSet("s", CHANGE_SET)).toBe("not-found");
    stderr = "An error occurred (AccessDenied)";
    expect(() => cfn.describeChangeSet("s", CHANGE_SET)).toThrow(/AccessDenied/);
  });

  it("fails clearly when the role can't be assumed", () => {
    expect(() =>
      awsCloudFormation(ROLE, "us-east-1", () => ({
        status: 254,
        stdout: "",
        stderr: "AccessDenied",
      })),
    ).toThrow(`could not assume ${ROLE}: AccessDenied`);
  });
});

describe("build output", () => {
  it("reads the unit and commit the Build action recorded", () => {
    expect(readBuildInfo("unit=orders-api-infra\ncommit=abc\n")).toEqual({
      unit: "orders-api-infra",
      commit: "abc",
    });
  });

  it("the Build action packages this script next to stacks-for.ts", () => {
    const commands = Object.values(
      (
        buildSpec(
          { name: "u", root: "r" },
          {
            step: "build",
            compute: "arm-small",
            packageJson: "r/package.json",
            chosenByUnit: false,
          },
        ) as { phases: Record<string, { commands: string[] }> }
      ).phases,
    ).flatMap((p) => p.commands);
    expect(commands.join("\n")).toContain(
      "pnpm exec launchway-pipeline copy-steps .pipeline-output",
    );
    expect(STEP_SCRIPTS).toEqual(["stacks-for.ts", "change-sets.ts"]);
  });
});

// --- Prepare --------------------------------------------------------------------------------------

const ACCOUNT = "444444444444";
const REGION = "us-east-1";
const ENV = `aws://${ACCOUNT}/${REGION}`;
const CFN_EXEC = `arn:aws:iam::${ACCOUNT}:role/cdk-hnb659fds-cfn-exec-role-${ACCOUNT}-${REGION}`;
const CHANGE_SET_ROLE = `arn:aws:iam::${ACCOUNT}:role/platform-change-sets`;

/** A cloud assembly manifest as CDK's default synthesizer writes it, for two stacks. */
const MANIFEST = JSON.stringify({
  version: "55.0.0",
  artifacts: {
    "api.assets": {
      type: "cdk:asset-manifest",
      properties: { file: "api.assets.json", requiresBootstrapStackVersion: 6 },
    },
    api: {
      type: "aws:cloudformation:stack",
      environment: ENV,
      dependencies: ["data", "api.assets"],
      properties: {
        templateFile: "api.template.json",
        stackName: "orders-api-prod",
        terminationProtection: true,
        tags: { domain: "orders", project: "orders-api", environment: "prod" },
        assumeRoleArn:
          "arn:${AWS::Partition}:iam::444444444444:role/cdk-hnb659fds-deploy-role-444444444444-us-east-1",
        cloudFormationExecutionRoleArn:
          "arn:${AWS::Partition}:iam::444444444444:role/cdk-hnb659fds-cfn-exec-role-444444444444-us-east-1",
        stackTemplateAssetObjectUrl:
          "s3://cdk-hnb659fds-assets-${AWS::AccountId}-${AWS::Region}/abc123.json",
        requiresBootstrapStackVersion: 6,
      },
    },
    data: {
      type: "aws:cloudformation:stack",
      environment: ENV,
      properties: {
        templateFile: "data.template.json",
        stackName: "orders-data-prod",
        notificationArns: ["arn:aws:sns:us-east-1:444444444444:stack-events"],
        assumeRoleArn:
          "arn:${AWS::Partition}:iam::444444444444:role/cdk-hnb659fds-deploy-role-444444444444-us-east-1",
        cloudFormationExecutionRoleArn:
          "arn:${AWS::Partition}:iam::444444444444:role/cdk-hnb659fds-cfn-exec-role-444444444444-us-east-1",
        stackTemplateAssetObjectUrl: "s3://cdk-hnb659fds-assets-444444444444-us-east-1/def456.json",
      },
    },
    staging: {
      type: "aws:cloudformation:stack",
      environment: "aws://300000000003/eu-west-1",
      properties: { templateFile: "staging.template.json", stackName: "orders-api-staging" },
    },
  },
});

const TEMPLATES: Record<string, string> = {
  "api.template.json": JSON.stringify({
    Parameters: {
      BootstrapVersion: {
        Type: "AWS::SSM::Parameter::Value<String>",
        Default: "/cdk-bootstrap/hnb659fds/version",
      },
      VpcId: { Type: "AWS::SSM::Parameter::Value<String>", Default: "/platform/network/vpc-id" },
    },
    Resources: { Queue: { Type: "AWS::SQS::Queue" } },
  }),
  "data.template.json": JSON.stringify({ Resources: { Table: { Type: "AWS::DynamoDB::Table" } } }),
};

const read = (file: string) => {
  const text = TEMPLATES[file];
  if (text === undefined) throw new Error(`no template ${file}`);
  return text;
};

const STACKS = assemblyStacks(MANIFEST, ACCOUNT, REGION, read);
const API = STACKS[1] as AssemblyStack;
const DATA = STACKS[0] as AssemblyStack;

/** A fake CloudFormation for Prepare: stacks by name, change sets that appear when created. */
function fakeWriter(
  stacks: Record<string, StackDescription>,
  options: {
    /** What a created change set looks like after `pending` looks. */
    created?: (input: CreateChangeSetInput) => ChangeSetDescription;
    pending?: number;
    /** Change sets already there, by stack name (made by someone else). */
    existing?: Record<string, ChangeSetDescription>;
    /** The ID CloudFormation gives the change set it creates; another one when it differs. */
    describedId?: (stackName: string) => string;
  } = {},
): ChangeSetWriter & { calls: string[]; inputs: CreateChangeSetInput[] } {
  const calls: string[] = [];
  const inputs: CreateChangeSetInput[] = [];
  const changeSets = new Map<string, { description: ChangeSetDescription; looks: number }>(
    Object.entries(options.existing ?? {}).map(([k, d]) => [k, { description: d, looks: 99 }]),
  );
  return {
    calls,
    inputs,
    describeStack(name) {
      calls.push(`describe-stack ${name}`);
      return stacks[name] ?? "not-found";
    },
    describeChangeSet(name, changeSet) {
      calls.push(`describe-change-set ${name}/${changeSet}`);
      const entry = changeSets.get(name);
      if (entry === undefined) return "not-found";
      entry.looks += 1;
      if (entry.looks <= (options.pending ?? 0)) {
        return { ChangeSetId: idOf(name), Status: "CREATE_IN_PROGRESS" };
      }
      return { ChangeSetId: options.describedId?.(name) ?? idOf(name), ...entry.description };
    },
    createChangeSet(input) {
      calls.push(
        `create-change-set ${input.StackName}/${input.ChangeSetName} ${input.ChangeSetType}`,
      );
      inputs.push(input);
      changeSets.set(input.StackName, {
        description: options.created?.(input) ?? ready({ Action: "Add", LogicalResourceId: "X" }),
        looks: 0,
      });
      return idOf(input.StackName);
    },
  };
}

const noWait = { sleep: () => {}, intervalMs: 1, attempts: 5 };

describe("assemblyStacks", () => {
  it("reads the environment's stacks in dependency order, with what CreateChangeSet needs", () => {
    expect(STACKS.map((s) => s.id)).toEqual(["data", "api"]);
    expect(API).toEqual({
      id: "api",
      stackName: "orders-api-prod",
      templateS3Url: "s3://cdk-hnb659fds-assets-444444444444-us-east-1/abc123.json",
      cfnExecRoleArn: CFN_EXEC,
      tags: { domain: "orders", project: "orders-api", environment: "prod" },
      parameters: {
        BootstrapVersion: {
          Type: "AWS::SSM::Parameter::Value<String>",
          Default: "/cdk-bootstrap/hnb659fds/version",
        },
        VpcId: { Type: "AWS::SSM::Parameter::Value<String>", Default: "/platform/network/vpc-id" },
      },
      resourceCount: 1,
    });
    expect(DATA.notificationArns).toEqual(["arn:aws:sns:us-east-1:444444444444:stack-events"]);
  });

  it("refuses a stack without a template asset or an execution role", () => {
    const manifest = JSON.parse(MANIFEST) as {
      artifacts: Record<string, { properties: Record<string, unknown> }>;
    };
    delete manifest.artifacts.data?.properties.stackTemplateAssetObjectUrl;
    expect(() => assemblyStacks(JSON.stringify(manifest), ACCOUNT, REGION, read)).toThrow(
      /data has no template asset/,
    );
    const noRole = JSON.parse(MANIFEST) as typeof manifest;
    delete noRole.artifacts.data?.properties.cloudFormationExecutionRoleArn;
    expect(() => assemblyStacks(JSON.stringify(noRole), ACCOUNT, REGION, read)).toThrow(
      /data has no CloudFormation execution role/,
    );
  });
});

describe("templateUrl", () => {
  it("is S3's regional endpoint, path style, as the CDK CLI builds it", () => {
    expect(templateUrl("s3://b/k/x.json", "us-east-1")).toBe(
      "https://s3.us-east-1.amazonaws.com/b/k/x.json",
    );
    expect(() => templateUrl("https://b/x.json", "us-east-1")).toThrow(/not an s3:/);
  });
});

describe("withAssumeRole", () => {
  it("makes the CDK CLI read with the change-set role, and leaves everything else as it was", () => {
    const rewritten = JSON.parse(withAssumeRole(MANIFEST, ["data", "api"], CHANGE_SET_ROLE)) as {
      artifacts: Record<string, { properties?: Record<string, unknown> }>;
    };
    const original = JSON.parse(MANIFEST) as typeof rewritten;
    for (const id of ["data", "api"]) {
      expect(rewritten.artifacts[id]?.properties?.assumeRoleArn).toBe(CHANGE_SET_ROLE);
      expect({ ...rewritten.artifacts[id]?.properties, assumeRoleArn: undefined }).toEqual({
        ...original.artifacts[id]?.properties,
        assumeRoleArn: undefined,
      });
    }
    expect(rewritten.artifacts["api.assets"]).toEqual(original.artifacts["api.assets"]);
    expect(rewritten.artifacts.staging).toEqual(original.artifacts.staging);
    expect(JSON.stringify(rewritten)).not.toContain("deploy-role");
  });

  it("refuses a stack without an assumeRoleArn rather than guess", () => {
    expect(() => withAssumeRole(MANIFEST, ["staging"], CHANGE_SET_ROLE)).toThrow(
      /staging has no assumeRoleArn/,
    );
  });
});

describe("inspectStacks", () => {
  it("reads every stack, and finds the new ones", () => {
    const cfn = fakeWriter({ "orders-data-prod": { StackStatus: "UPDATE_COMPLETE" } });
    const existing = inspectStacks(cfn, STACKS, ACCOUNT, REGION);
    expect(existing.get("orders-api-prod")).toBe("not-found");
    expect(isNewStack(existing.get("orders-api-prod") ?? "not-found")).toBe(true);
    expect(isNewStack({ StackStatus: "REVIEW_IN_PROGRESS" })).toBe(true);
    expect(isNewStack({ StackStatus: "UPDATE_ROLLBACK_COMPLETE" })).toBe(false);
    expect(cfn.calls).toEqual([
      "describe-stack orders-data-prod",
      "describe-stack orders-api-prod",
    ]);
  });

  it("refuses a stack whose first creation failed: a person deletes it, preparing never does", () => {
    for (const status of ["ROLLBACK_COMPLETE", "ROLLBACK_FAILED"]) {
      const cfn = fakeWriter({ "orders-api-prod": { StackStatus: status } });
      expect(() => inspectStacks(cfn, STACKS, ACCOUNT, REGION)).toThrow(
        new RegExp(
          `nothing was published or prepared[\\s\\S]*orders-api-prod is ${status}: its first creation failed[\\s\\S]*A person must delete it[\\s\\S]*delete-stack --stack-name orders-api-prod --region us-east-1, in account 444444444444[\\s\\S]*Retry all actions`,
        ),
      );
      expect(cfn.calls.every((c) => c.startsWith("describe-stack "))).toBe(true);
    }
  });

  it("refuses a template without resources instead of deleting the stack, and names every problem", () => {
    const empty: AssemblyStack = { ...API, resourceCount: 0 };
    const cfn = fakeWriter({
      "orders-api-prod": { StackStatus: "UPDATE_COMPLETE" },
      "orders-data-prod": { StackStatus: "ROLLBACK_COMPLETE" },
    });
    let message = "";
    try {
      inspectStacks(cfn, [DATA, empty], ACCOUNT, REGION);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("orders-data-prod is ROLLBACK_COMPLETE");
    expect(message).toContain(
      "orders-api-prod has no resources in its template; deploying it would delete the stack, which preparing never does",
    );
    expect(() => inspectStacks(fakeWriter({}), [empty], ACCOUNT, REGION)).toThrow(
      /nothing to create: remove the stack from the app/,
    );
  });
});

describe("changeSetInput", () => {
  const description = "Launchway: orders-api-infra at abc, prod.";

  it("creates a stack that doesn't exist yet, with every parameter at its default", () => {
    expect(changeSetInput(API, "not-found", CHANGE_SET, REGION, description)).toEqual({
      StackName: "orders-api-prod",
      ChangeSetName: CHANGE_SET,
      ChangeSetType: "CREATE",
      TemplateURL:
        "https://s3.us-east-1.amazonaws.com/cdk-hnb659fds-assets-444444444444-us-east-1/abc123.json",
      Parameters: [],
      Capabilities: ["CAPABILITY_IAM", "CAPABILITY_NAMED_IAM", "CAPABILITY_AUTO_EXPAND"],
      RoleARN: CFN_EXEC,
      Tags: [
        { Key: "domain", Value: "orders" },
        { Key: "project", Value: "orders-api" },
        { Key: "environment", Value: "prod" },
      ],
      IncludeNestedStacks: true,
      Description: description,
    });
    // A stack an earlier attempt created but never executed is still created.
    expect(
      changeSetInput(API, { StackStatus: "REVIEW_IN_PROGRESS" }, CHANGE_SET, REGION, description)
        .ChangeSetType,
    ).toBe("CREATE");
    expect(CAPABILITIES).toEqual([
      "CAPABILITY_IAM",
      "CAPABILITY_NAMED_IAM",
      "CAPABILITY_AUTO_EXPAND",
    ]);
  });

  it("updates an existing stack, keeping the parameters it has (the CDK CLI's --previous-parameters)", () => {
    const input = changeSetInput(
      API,
      { StackStatus: "UPDATE_COMPLETE", Parameters: [{ ParameterKey: "BootstrapVersion" }] },
      CHANGE_SET,
      REGION,
      description,
    );
    expect(input.ChangeSetType).toBe("UPDATE");
    // VpcId is new in this template: its default applies, as with the CDK CLI.
    expect(input.Parameters).toEqual([
      { ParameterKey: "BootstrapVersion", UsePreviousValue: true },
    ]);
    expect(input).not.toHaveProperty("NotificationARNs");
  });

  it("passes the stack's notification topics, and refuses a parameter without any value", () => {
    expect(
      changeSetInput(DATA, "not-found", CHANGE_SET, REGION, description).NotificationARNs,
    ).toEqual(["arn:aws:sns:us-east-1:444444444444:stack-events"]);
    const required: AssemblyStack = { ...API, parameters: { Secret: {} } };
    expect(() => changeSetInput(required, "not-found", CHANGE_SET, REGION, description)).toThrow(
      "orders-api-prod: these parameters have no value: Secret.",
    );
  });
});

describe("createChangeSets", () => {
  it("creates each stack's change set in order and waits for CloudFormation, never executing anything", () => {
    const cfn = fakeWriter(
      { "orders-data-prod": { StackStatus: "UPDATE_COMPLETE", Parameters: [] } },
      { pending: 2 },
    );
    const existing = inspectStacks(cfn, STACKS, ACCOUNT, REGION);
    const slept: number[] = [];
    const ids = createChangeSets(cfn, STACKS, existing, CHANGE_SET, REGION, "d", {
      sleep: (ms) => slept.push(ms),
      intervalMs: 7,
      attempts: 10,
    });
    expect(ids).toEqual(approvedFor(STACKS));
    expect(cfn.calls.filter((c) => !c.startsWith("describe"))).toEqual([
      `create-change-set orders-data-prod/${CHANGE_SET} UPDATE`,
      `create-change-set orders-api-prod/${CHANGE_SET} CREATE`,
    ]);
    expect(slept.length).toBeGreaterThan(0);
    expect(slept.every((ms) => ms === 7)).toBe(true);
  });

  it("never replaces a change set: one of the same name already there stops it", () => {
    const cfn = fakeWriter(
      { "orders-data-prod": { StackStatus: "UPDATE_COMPLETE" } },
      { existing: { "orders-data-prod": NO_CHANGES } },
    );
    expect(() =>
      createChangeSets(
        cfn,
        [DATA],
        new Map([["orders-data-prod", { StackStatus: "UPDATE_COMPLETE" }]]),
        CHANGE_SET,
        REGION,
        "d",
        noWait,
      ),
    ).toThrow(
      `orders-data-prod already has a change set named ${CHANGE_SET}, which this attempt didn't create. Preparing never replaces a change set`,
    );
    expect(cfn.calls.filter((c) => !c.startsWith("describe"))).toEqual([]);
  });

  it("stops when the change set it finds isn't the one it created", () => {
    const cfn = fakeWriter({}, { describedId: (name) => idOf(name, CHANGE_SET, 3) });
    expect(() => createChangeSets(cfn, [DATA], new Map(), CHANGE_SET, REGION, "d", noWait)).toThrow(
      `orders-data-prod: the change set ${CHANGE_SET} is ${idOf("orders-data-prod", CHANGE_SET, 3)}, not ${idOf("orders-data-prod")} that this attempt created.`,
    );
  });

  it("keeps a change set without changes, which summarize and execute read as no changes", () => {
    const cfn = fakeWriter({}, { created: () => NO_CHANGES });
    expect(() =>
      createChangeSets(cfn, [DATA], new Map(), CHANGE_SET, REGION, "d", noWait),
    ).not.toThrow();
    expect(cfn.calls.some((c) => c.includes("delete"))).toBe(false);
  });

  it("stops with CloudFormation's reason when a change set can't be created, or takes too long", () => {
    const failing = fakeWriter(
      {},
      { created: () => ({ Status: "FAILED", StatusReason: "No export named vpc-id found" }) },
    );
    expect(() =>
      createChangeSets(failing, STACKS, new Map(), CHANGE_SET, REGION, "d", noWait),
    ).toThrow(
      `orders-data-prod: CloudFormation could not create the change set ${CHANGE_SET}: FAILED (No export named vpc-id found).`,
    );
    // It stopped at the first stack.
    expect(failing.inputs.map((i) => i.StackName)).toEqual(["orders-data-prod"]);
    const slow = fakeWriter({}, { pending: 100 });
    expect(() =>
      createChangeSets(slow, [DATA], new Map(), CHANGE_SET, REGION, "d", noWait),
    ).toThrow(/still not created after/);
  });
});

describe("the Prepare commands", () => {
  it("publish the assets with the CDK CLI's publish-assets, only the environment's stacks", () => {
    expect(publishArgs("aws-cdk/bin/cdk", "cdk.out", ["data", "api"]).join(" ")).toBe(
      "aws-cdk/bin/cdk publish-assets --unstable=publish-assets --app cdk.out --exclusively --ci --no-notices data api",
    );
  });

  it("use the change-set role to prepare and summarize, and the deploy role only to execute", () => {
    expect(roleVariable("prepare")).toBe("CHANGE_SET_ROLE_ARN");
    expect(roleVariable("summarize")).toBe("CHANGE_SET_ROLE_ARN");
    expect(roleVariable("execute")).toBe("DEPLOY_ROLE_ARN");
  });

  it("call CloudFormation through the AWS CLI with the assumed role's credentials", () => {
    const calls: { args: readonly string[]; key?: string }[] = [];
    const cfn = awsCloudFormation(CHANGE_SET_ROLE, REGION, (_command, args, env) => {
      calls.push({ args, ...(env?.AWS_ACCESS_KEY_ID ? { key: env.AWS_ACCESS_KEY_ID } : {}) });
      if (args[0] === "sts") {
        return {
          status: 0,
          stderr: "",
          stdout: JSON.stringify({
            Credentials: { AccessKeyId: "ASIACS", SecretAccessKey: "s", SessionToken: "t" },
          }),
        };
      }
      if (args[1] === "describe-stacks") {
        return args[3] === "missing"
          ? {
              status: 254,
              stdout: "",
              stderr: "ValidationError: Stack with id missing does not exist",
            }
          : {
              status: 0,
              stderr: "",
              stdout: JSON.stringify({ Stacks: [{ StackStatus: "UPDATE_COMPLETE" }] }),
            };
      }
      if (args[1] === "create-change-set") {
        return {
          status: 0,
          stderr: "",
          stdout: JSON.stringify({ Id: idOf("orders-api-prod"), StackId: "arn:stack" }),
        };
      }
      return { status: 0, stderr: "", stdout: "{}" };
    });
    expect(cfn.describeStack("orders-api-prod")).toEqual({ StackStatus: "UPDATE_COMPLETE" });
    expect(cfn.describeStack("missing")).toBe("not-found");
    const input = changeSetInput(API, "not-found", CHANGE_SET, REGION, "d");
    expect(cfn.createChangeSet(input)).toBe(idOf("orders-api-prod"));
    cfn.updateTerminationProtection("orders-api-prod", true);
    cfn.updateTerminationProtection("orders-api-prod", false);
    expect(calls[0]?.args).toContain(CHANGE_SET_ROLE);
    expect(calls.slice(1).map((c) => c.key)).toEqual([
      "ASIACS",
      "ASIACS",
      "ASIACS",
      "ASIACS",
      "ASIACS",
    ]);
    expect(calls[3]?.args).toEqual([
      "cloudformation",
      "create-change-set",
      "--cli-input-json",
      JSON.stringify(input),
      "--output",
      "json",
    ]);
    expect(calls[4]?.args).toEqual([
      "cloudformation",
      "update-termination-protection",
      "--stack-name",
      "orders-api-prod",
      "--enable-termination-protection",
      "--output",
      "json",
    ]);
    expect(calls[5]?.args).toContain("--no-enable-termination-protection");
    // Nothing here can delete a change set.
    expect(Object.keys(cfn)).not.toContain("deleteChangeSet");
  });

  it("say what to do when the change-set role can't be assumed", () => {
    expect(() =>
      awsCloudFormation(
        CHANGE_SET_ROLE,
        REGION,
        () => ({ status: 254, stdout: "", stderr: "AccessDenied" }),
        CHANGE_SET_ROLE_HINT,
      ),
    ).toThrow(
      /could not assume .*platform-change-sets: AccessDenied\n.*pnpm account:deploy <environment>/,
    );
  });
});

describe("prepare", () => {
  const OPTIONS = {
    assembly: "cdk.out",
    account: ACCOUNT,
    region: REGION,
    changeSet: CHANGE_SET,
    cli: "aws-cdk/bin/cdk",
    changeSetRoleArn: CHANGE_SET_ROLE,
    description: "d",
  };

  /** Records every step, in order, in one list. */
  function recorded(stacks: Record<string, StackDescription>, publishStatus = 0) {
    const cfn = fakeWriter(stacks);
    const events: string[] = [];
    const writer: ChangeSetWriter = {
      describeStack: (name) => {
        events.push(`check ${name}`);
        return cfn.describeStack(name);
      },
      describeChangeSet: (name, changeSet) => cfn.describeChangeSet(name, changeSet),
      createChangeSet: (input) => {
        events.push(`create ${input.StackName}`);
        return cfn.createChangeSet(input);
      },
    };
    let manifest = "";
    const deps = {
      cfn: writer,
      readAssemblyFile: (file: string) => (file === "manifest.json" ? MANIFEST : read(file)),
      writeManifest: (json: string) => {
        events.push("write manifest");
        manifest = json;
      },
      runNode: (args: readonly string[]) => {
        events.push(`node ${args.slice(0, 2).join(" ")}`);
        return publishStatus;
      },
      waiting: noWait,
    };
    return { events, deps, manifest: () => manifest };
  }

  it("checks the stacks, points the manifest at the change-set role, publishes, then creates", () => {
    const { events, deps, manifest } = recorded({
      "orders-data-prod": { StackStatus: "UPDATE_COMPLETE" },
    });
    expect(prepare(OPTIONS, deps)).toBe(0);
    expect(events).toEqual([
      "check orders-data-prod",
      "check orders-api-prod",
      "write manifest",
      "node aws-cdk/bin/cdk publish-assets",
      "create orders-data-prod",
      "create orders-api-prod",
    ]);
    expect(manifest()).not.toContain("deploy-role");
    expect(manifest()).toContain(CHANGE_SET_ROLE);
  });

  it("creates nothing when publishing fails", () => {
    const { events, deps } = recorded({}, 1);
    expect(prepare(OPTIONS, deps)).toBe(1);
    expect(events.filter((e) => e.startsWith("create"))).toEqual([]);
    expect(events.at(-1)).toBe("node aws-cdk/bin/cdk publish-assets");
  });

  it("publishes and creates nothing when a stack can't be prepared", () => {
    const { events, deps } = recorded({ "orders-api-prod": { StackStatus: "ROLLBACK_COMPLETE" } });
    expect(() => prepare(OPTIONS, deps)).toThrow(/nothing was published or prepared/);
    expect(events).toEqual(["check orders-data-prod", "check orders-api-prod"]);
  });
});
