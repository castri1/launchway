import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Environment } from "@launchway/config";
import { App, type CfnResource, Stack, Validations } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { AttributeType, CfnTable, Table, TableV2 } from "aws-cdk-lib/aws-dynamodb";
import { Key } from "aws-cdk-lib/aws-kms";
import { Architecture, Code, Function as LambdaFunction, Runtime } from "aws-cdk-lib/aws-lambda";
import { LogGroup } from "aws-cdk-lib/aws-logs";
import { Queue } from "aws-cdk-lib/aws-sqs";
import { afterEach, describe, expect, it } from "vitest";
import { ENVIRONMENT_VARIABLE, launchwayApp, ProjectStack } from "./app.ts";
import { LaunchwayChecks } from "./checks.ts";
import {
  frameFileLine,
  listSuppressions,
  normalizeRuleId,
  SUPPRESSION_SITE_METADATA,
  suppress,
} from "./suppress.ts";
import { testApp, testEnvironments, testStack } from "./test-helpers.ts";

afterEach(() => {
  delete process.env[ENVIRONMENT_VARIABLE];
});

describe("launchwayApp", () => {
  it("creates one stack per environment, in order, with the account and region from the config", () => {
    const { stacks } = testApp(() => {});
    expect(stacks.map((s) => s.stackName)).toEqual([
      "orders-orders-api-staging",
      "orders-orders-api-prod",
    ]);
    expect(stacks.map((s) => [s.account, s.region])).toEqual([
      ["222222222222", "us-east-1"],
      ["333333333333", "us-east-1"],
    ]);
    expect(stacks.map((s) => s.production)).toEqual([false, true]);
    expect(stacks.map((s) => s.terminationProtection)).toEqual([false, true]);
    expect(stacks[0]?.eventSource).toBe("orders.orders-api");
  });

  it("creates one stack per environment of the config it is given, in order", () => {
    const [staging, prod] = testEnvironments as [Environment, Environment];
    const qa: Environment = { ...staging, name: "qa", account: "444444444444" };
    const { stacks } = launchwayApp({
      config: { environments: [staging, qa, prod] },
      domain: "orders",
      project: "orders-api",
      app: new App(),
      build: () => {},
    });
    expect(stacks.map((s) => s.stackName)).toEqual([
      "orders-orders-api-staging",
      "orders-orders-api-qa",
      "orders-orders-api-prod",
    ]);
    expect(stacks.map((s) => s.production)).toEqual([false, false, true]);
    expect(stacks[1]?.environmentNames).toEqual(["staging", "qa", "prod"]);
  });

  it("synthesizes only the environment selected by LAUNCHWAY_ENVIRONMENT or the context", () => {
    process.env[ENVIRONMENT_VARIABLE] = "prod";
    expect(testApp(() => {}).stacks.map((s) => s.config.name)).toEqual(["prod"]);
    delete process.env[ENVIRONMENT_VARIABLE];

    const app = new App({ context: { environment: "staging" } });
    expect(testApp(() => {}, { app }).stacks.map((s) => s.config.name)).toEqual(["staging"]);
  });

  it("rejects an unknown environment and names that are not kebab-case", () => {
    expect(() => testApp(() => {}, { only: "qa" })).toThrow(/Valid names: staging, prod/);
    expect(() => testApp(() => {}, { domain: "Orders" })).toThrow(/must be kebab-case/);
  });

  it("tags every resource with domain, project and environment", () => {
    const stack = testStack((s) => {
      const queue = new Queue(s, "Queue", { enforceSSL: true });
      suppress(
        queue,
        "AwsSolutions-SQS3",
        "Test queue without a dead-letter queue, only for tags.",
      );
    }, "prod");
    Template.fromStack(stack).hasResourceProperties("AWS::SQS::Queue", {
      Tags: Match.arrayWith([
        { Key: "domain", Value: "orders" },
        { Key: "environment", Value: "prod" },
        { Key: "project", Value: "orders-api" },
      ]),
    });
  });

  it("marks every template as checked, for pnpm check:templates; an app without the checks does not", () => {
    const stack = testStack(() => {});
    expect(Template.fromStack(stack).toJSON().Metadata).toEqual({
      "Launchway::Checks": ["AwsSolutions", "Launchway", "LaunchwaySuppressions"],
    });
    const plain = new Stack(new App(), "Plain");
    expect(Template.fromStack(plain).toJSON().Metadata).toBeUndefined();
  });

  it("is reachable from any construct through ProjectStack.of", () => {
    const stack = testStack(() => {});
    expect(ProjectStack.of(new Queue(stack, "Q")).config.name).toBe("staging");
    expect(() => ProjectStack.of(new Stack(new App(), "Plain"))).toThrow(
      /not inside a ProjectStack/,
    );
  });
});

describe("checks on synthesis", () => {
  it("fails synthesis on a cdk-nag error and names the rule", () => {
    const stack = testStack((s) => new Queue(s, "Queue"));
    expect(() => Template.fromStack(stack)).toThrow(/AwsSolutions-SQS4/);
  });

  it("passes once the finding is suppressed with a reason", () => {
    const stack = testStack((s) => {
      const queue = new Queue(s, "Queue");
      suppress(queue, "AwsSolutions-SQS4", "Test queue that only checks suppressions work.");
      suppress(queue, "AwsSolutions-SQS3", "Test queue that only checks suppressions work.");
    });
    expect(() => Template.fromStack(stack)).not.toThrow();
    expect(listSuppressions(stack).map((s) => s.ruleId)).toEqual([
      "AwsSolutions-SQS4",
      "AwsSolutions-SQS3",
    ]);
  });

  it("requires a real reason and a real rule ID", () => {
    const stack = testStack(() => {});
    const queue = new Queue(stack, "Queue");
    expect(() => suppress(queue, "AwsSolutions-SQS4", "ok")).toThrow(/at least 20 characters/);
    expect(() => suppress(queue, "SQS4", "A reason that is long enough.")).toThrow(/not a rule ID/);
  });

  it("rejects customer-managed KMS keys (Launchway-NoCustomerManagedKey)", () => {
    const stack = testStack((s) => new Key(s, "Key", { enableKeyRotation: true }));
    expect(() => Template.fromStack(stack)).toThrow(/Launchway-NoCustomerManagedKey/);
  });

  it("reports non-ARM Lambdas as a warning that does not fail synthesis", () => {
    const stack = testStack((s) => {
      const fn = new LambdaFunction(s, "X86", {
        code: Code.fromInline("exports.handler = async () => {}"),
        handler: "index.handler",
        runtime: Runtime.NODEJS_26_X,
      });
      suppress(
        fn,
        "AwsSolutions-IAM4",
        "Test function with the default role, only for the ARM check.",
      );
    });
    expect(() => Template.fromStack(stack)).not.toThrow();
    const report = new LaunchwayChecks().validateScope(stack);
    expect(report.violations.map((v) => [v.ruleName, v.severity])).toEqual([
      ["Launchway-LambdaArm64", "warning"],
    ]);
  });
});

const REASON = "A test resource that only checks how suppressions work.";
const BASIC_ROLE =
  "Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole";
/** A queue whose only finding is AwsSolutions-SQS3 (no dead-letter queue). */
const queueWithoutDlq = (scope: Stack, id = "Queue") => new Queue(scope, id, { enforceSSL: true });
const synthError = (stack: Stack): string => {
  try {
    Template.fromStack(stack);
  } catch (error) {
    return (error as Error).message;
  }
  return "";
};

describe("suppress() is the only way to accept a finding", () => {
  it.each([
    ["AwsSolutions-IAM4", "AwsSolutions-IAM4"],
    [`AwsSolutions-IAM4[${BASIC_ROLE}]`, `AwsSolutions-IAM4[${BASIC_ROLE}]`],
    ["AwsSolutions::AwsSolutions-IAM4", "AwsSolutions-IAM4"],
    [`AwsSolutions::AwsSolutions-IAM4[${BASIC_ROLE}]`, `AwsSolutions-IAM4[${BASIC_ROLE}]`],
    ["'Launchway::Launchway-NoCustomerManagedKey'", "Launchway-NoCustomerManagedKey"],
    [" Annotation::AwsSolutions-SQS3 ", "AwsSolutions-SQS3"],
  ])("normalizes %j to %j", (input, expected) => {
    expect(normalizeRuleId(input)).toBe(expected);
  });

  it("rejects IDs that mix packs or are not rules", () => {
    expect(() => normalizeRuleId("AwsSolutions::Launchway-NoIamUser")).toThrow(/mixes packs/);
    expect(() => normalizeRuleId("CloudFormation-Validate::W3010")).toThrow(/not a rule ID/);
  });

  it("accepts every form the synthesis error and cdk-nag show", () => {
    const stack = testStack((s) => {
      suppress(queueWithoutDlq(s), "'AwsSolutions::AwsSolutions-SQS3'", REASON);
      suppress(
        new Key(s, "Key", { enableKeyRotation: true }),
        "Launchway::Launchway-NoCustomerManagedKey",
        REASON,
      );
      const fn = new LambdaFunction(s, "Fn", {
        code: Code.fromInline("exports.handler = async () => {}"),
        handler: "index.handler",
        runtime: Runtime.NODEJS_26_X,
        architecture: Architecture.ARM_64,
      });
      suppress(fn, { id: "AwsSolutions-IAM4", reason: REASON, appliesTo: [BASIC_ROLE] });
    });
    expect(synthError(stack)).toBe("");
    expect(listSuppressions(stack).map((s) => [s.ruleId, s.viaSuppress])).toEqual([
      ["AwsSolutions-SQS3", true],
      ["Launchway-NoCustomerManagedKey", true],
      [`AwsSolutions-IAM4[${BASIC_ROLE}]`, true],
    ]);
  });

  it("says in the synthesis error how to suppress, and not how to acknowledge", () => {
    const message = synthError(testStack((s) => queueWithoutDlq(s)));
    expect(message).toMatch(/AwsSolutions-SQS3/);
    expect(message).toContain(
      'suppress(construct, "AwsSolutions-SQS3", "<why it does not apply, at least 20 characters>") from @launchway/cdk-patterns',
    );
    expect(message).not.toMatch(/Acknowledge with/);
  });

  it("fails synthesis on Validations.acknowledge() with the pack prefix the error prints", () => {
    const stack = testStack((s) => {
      Validations.of(queueWithoutDlq(s)).acknowledge({
        id: "AwsSolutions::AwsSolutions-SQS3",
        reason: REASON,
      });
    });
    expect(synthError(stack)).toMatch(
      /"AwsSolutions::AwsSolutions-SQS3" is suppressed without suppress\(\)\. Only suppress\(\) may accept a check finding: use suppress\(construct, ruleId, reason\) from @launchway\/cdk-patterns/,
    );
  });

  it("fails synthesis on Validations.acknowledge() with a bare rule ID", () => {
    const stack = testStack((s) => {
      Validations.of(queueWithoutDlq(s)).acknowledge({ id: "AwsSolutions-SQS3", reason: REASON });
    });
    expect(synthError(stack)).toMatch(/AwsSolutions-SQS3" is suppressed without suppress\(\)/);
  });

  it("fails synthesis on Validations.acknowledge() added inside a child's validation, on a resource", () => {
    // CDK runs construct validations in tree order, after the app's own; cdk-nag reads the
    // acknowledgements later, when it runs. The check must see this one too.
    const stack = testStack((s) => {
      const queue = queueWithoutDlq(s);
      queue.node.addValidation({
        validate: () => {
          Validations.of(queue).acknowledge({ id: "AwsSolutions-SQS3", reason: "x" });
          return [];
        },
      });
    });
    expect(synthError(stack)).toMatch(
      /orders-orders-api-staging\/Queue: "Annotation::AwsSolutions-SQS3" is suppressed without suppress\(\)/,
    );
  });

  it("fails synthesis on Validations.acknowledge() added inside a child's validation, on a whole stack", () => {
    const stack = testStack((s) => {
      const queue = queueWithoutDlq(s);
      queue.node.addValidation({
        validate: () => {
          Validations.of(s).acknowledge({ id: "AwsSolutions-SQS3", reason: "x" });
          return [];
        },
      });
    });
    expect(synthError(stack)).toMatch(
      /orders-orders-api-staging: "Annotation::AwsSolutions-SQS3" is suppressed without suppress\(\)/,
    );
  });

  it("fails synthesis on raw acknowledgement metadata with an empty reason", () => {
    const stack = testStack((s) => {
      queueWithoutDlq(s).node.addMetadata(Validations.ACKNOWLEDGED_RULES_METADATA_KEY, {
        "Annotation::AwsSolutions-SQS3": "",
      });
    });
    expect(synthError(stack)).toMatch(
      /"Annotation::AwsSolutions-SQS3" is suppressed without suppress\(\)/,
    );
  });

  it("fails synthesis on cdk-nag 2's cdk_nag metadata", () => {
    const stack = testStack((s) => {
      const queue = queueWithoutDlq(s);
      (queue.node.defaultChild as CfnResource).addMetadata("cdk_nag", {
        rules_to_suppress: [{ id: "AwsSolutions-SQS3", reason: REASON }],
      });
    });
    expect(synthError(stack)).toMatch(
      /"cdk_nag:AwsSolutions-SQS3" is suppressed without suppress\(\)/,
    );
  });

  it("rejects a suppression on a whole stack, even with a bare rule ID", () => {
    let error: unknown;
    const stack = testStack((s) => {
      queueWithoutDlq(s);
      try {
        suppress(s, "AwsSolutions-SQS3", REASON);
      } catch (e) {
        error = e;
      }
    });
    expect(String(error)).toMatch(/not on a whole stack or app/);
    expect(synthError(stack)).toMatch(/AwsSolutions-SQS3/);
  });

  it("lists suppressions in every form, and which ones suppress() wrote", () => {
    const stack = testStack((s) => {
      suppress(queueWithoutDlq(s, "A"), "AwsSolutions-SQS3", REASON);
      Validations.of(queueWithoutDlq(s, "B")).acknowledge({
        id: "AwsSolutions::AwsSolutions-SQS3",
        reason: REASON,
      });
      queueWithoutDlq(s, "C").node.addMetadata(Validations.ACKNOWLEDGED_RULES_METADATA_KEY, {
        "Annotation::AwsSolutions-SQS3": "",
      });
      (queueWithoutDlq(s, "D").node.defaultChild as CfnResource).addMetadata("cdk_nag", {
        rules_to_suppress: [{ id: "AwsSolutions-SQS3", reason: REASON }],
      });
    });
    expect(
      listSuppressions(stack).map((s) => [
        s.path.split("/").slice(1).join("/"),
        s.recordedId,
        s.viaSuppress,
      ]),
    ).toEqual([
      ["A", "Annotation::AwsSolutions-SQS3", true],
      ["B", "AwsSolutions::AwsSolutions-SQS3", false],
      ["C", "Annotation::AwsSolutions-SQS3", false],
      ["D/Resource", "cdk_nag:AwsSolutions-SQS3", false],
    ]);
  });

  it("records where suppress() was called, for the knowledge catalog, in the synthesized metadata", () => {
    const app = new App();
    const stack = new Stack(app, "Sites");
    const queue = queueWithoutDlq(stack, "Q");
    const callLine = Number(new Error().stack?.match(/app\.test\.ts:(\d+)/)?.[1]) + 1;
    suppress(queue, "AwsSolutions-SQS3", REASON);
    const entries = app
      .synth()
      .getStackByName("Sites")
      .findMetadataByType(SUPPRESSION_SITE_METADATA);
    expect(entries.map((e) => e.path)).toEqual(["/Sites/Q"]);
    const data = entries[0]?.data as unknown as { rule: string; frames: string[] };
    expect(data.rule).toBe("AwsSolutions-SQS3");
    // The caller first: suppress() itself is not in the frames.
    expect(data.frames[0]).toBe(`${fileURLToPath(import.meta.url)}:${callLine}`);
    expect(data.frames.every((f) => path.isAbsolute(f) && /:\d+$/.test(f))).toBe(true);
  });

  it("reads a file and line from every form of stack frame", () => {
    expect(frameFileLine("    at Object.build (file:///repo/a%20b/stack.ts:12:5)")).toBe(
      "/repo/a b/stack.ts:12",
    );
    expect(frameFileLine("    at /repo/node_modules/x/dist/api.js:3:1")).toBe(
      "/repo/node_modules/x/dist/api.js:3",
    );
    expect(frameFileLine("    at new Api (/repo/api.js:7)")).toBe("/repo/api.js:7");
    expect(frameFileLine("    at Array.map (<anonymous>)")).toBeNull();
    expect(frameFileLine("    at node:internal/modules/run_main:1:2")).toBeNull();
    expect(frameFileLine("Error")).toBeNull();
  });
});

describe("secure defaults", () => {
  it("gives log groups a one-month retention when none is set", () => {
    const stack = testStack((s) => {
      const group = new LogGroup(s, "Logs");
      (group.node.defaultChild as unknown as { retentionInDays?: number }).retentionInDays =
        undefined;
    });
    Template.fromStack(stack).hasResourceProperties("AWS::Logs::LogGroup", {
      RetentionInDays: 30,
    });
  });

  it("protects DynamoDB tables in production only", () => {
    const build = (s: Stack) => {
      const table = new Table(s, "Table", {
        partitionKey: { name: "id", type: AttributeType.STRING },
      });
      suppress(
        table,
        "AwsSolutions-DDB3",
        "Point-in-time recovery is added for prod by the aspect.",
      );
      return table;
    };
    const prod = Template.fromStack(testStack(build, "prod"));
    prod.hasResource("AWS::DynamoDB::Table", {
      DeletionPolicy: "Retain",
      Properties: Match.objectLike({
        DeletionProtectionEnabled: true,
        PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
      }),
    });
    const staging = testStack(build, "staging");
    const template = Template.fromStack(staging);
    const table = staging.node.findAll().find((c) => c instanceof CfnTable) as CfnTable;
    expect(table.deletionProtectionEnabled).toBeUndefined();
    template.hasResourceProperties(
      "AWS::DynamoDB::Table",
      Match.not(Match.objectLike({ DeletionProtectionEnabled: true })),
    );
  });

  it("protects only the environment marked production, also when it isn't last", () => {
    const [staging, prod] = testEnvironments as [Environment, Environment];
    const dr: Environment = { ...staging, name: "dr", account: "444444444444" };
    const environments = [staging, { ...prod, production: true as const }, dr];
    const { stacks } = testApp(
      (s) => {
        const table = new Table(s, "Table", {
          partitionKey: { name: "id", type: AttributeType.STRING },
        });
        suppress(
          table,
          "AwsSolutions-DDB3",
          "Point-in-time recovery is added for prod by the aspect.",
        );
      },
      { config: { environments } },
    );
    expect(stacks.map((s) => [s.stackName, s.production, s.terminationProtection])).toEqual([
      ["orders-orders-api-staging", false, false],
      ["orders-orders-api-prod", true, true],
      ["orders-orders-api-dr", false, false],
    ]);
    const protectedTable = Match.objectLike({
      DeletionProtectionEnabled: true,
      PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
    });
    const [stagingStack, prodStack, drStack] = stacks as readonly ProjectStack[] as [
      ProjectStack,
      ProjectStack,
      ProjectStack,
    ];
    Template.fromStack(prodStack).hasResource("AWS::DynamoDB::Table", {
      DeletionPolicy: "Retain",
      Properties: protectedTable,
    });
    for (const stack of [stagingStack, drStack]) {
      Template.fromStack(stack).hasResourceProperties(
        "AWS::DynamoDB::Table",
        Match.not(Match.objectLike({ DeletionProtectionEnabled: true })),
      );
    }
  });

  it("retains SQS queues in production only", () => {
    const build = (s: Stack) => {
      const queue = new Queue(s, "Queue", { enforceSSL: true });
      suppress(queue, "AwsSolutions-SQS3", "Test queue that only checks the removal policy.");
    };
    Template.fromStack(testStack(build, "prod")).hasResource("AWS::SQS::Queue", {
      DeletionPolicy: "Retain",
      UpdateReplacePolicy: "Retain",
    });
    Template.fromStack(testStack(build, "staging")).hasResource("AWS::SQS::Queue", {
      DeletionPolicy: "Delete",
      UpdateReplacePolicy: "Delete",
    });
  });

  it("protects DynamoDB global tables (TableV2) on every replica in production only", () => {
    const build = (s: Stack) => {
      const table = new TableV2(s, "Table", {
        partitionKey: { name: "id", type: AttributeType.STRING },
        replicas: [{ region: "us-west-2" }],
      });
      suppress(
        table,
        "AwsSolutions-DDB3",
        "Point-in-time recovery is added for prod by the aspect.",
      );
    };
    const protectedReplica = Match.objectLike({
      DeletionProtectionEnabled: true,
      PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
    });
    Template.fromStack(testStack(build, "prod")).hasResource("AWS::DynamoDB::GlobalTable", {
      DeletionPolicy: "Retain",
      UpdateReplacePolicy: "Retain",
      Properties: Match.objectLike({ Replicas: [protectedReplica, protectedReplica] }),
    });
    const staging = Template.fromStack(testStack(build, "staging"));
    const [replicas] = Object.values(staging.findResources("AWS::DynamoDB::GlobalTable")).map(
      (r) => r.Properties.Replicas as Record<string, unknown>[],
    );
    expect(replicas).toHaveLength(2);
    expect(replicas?.some((r) => "DeletionProtectionEnabled" in r)).toBe(false);
    expect(replicas?.some((r) => "PointInTimeRecoverySpecification" in r)).toBe(false);
    staging.hasResource("AWS::DynamoDB::GlobalTable", { DeletionPolicy: "Retain" });
  });

  it("keeps a replica setting that was set explicitly", () => {
    const stack = testStack((s) => {
      const table = new TableV2(s, "Table", {
        partitionKey: { name: "id", type: AttributeType.STRING },
        deletionProtection: false,
      });
      suppress(
        table,
        "AwsSolutions-DDB3",
        "Point-in-time recovery is added for prod by the aspect.",
      );
    }, "prod");
    Template.fromStack(stack).hasResourceProperties("AWS::DynamoDB::GlobalTable", {
      Replicas: [Match.objectLike({ DeletionProtectionEnabled: false })],
    });
  });

  it("uses the test environments", () => {
    expect(testEnvironments.map((e) => e.name)).toEqual(["staging", "prod"]);
  });
});
