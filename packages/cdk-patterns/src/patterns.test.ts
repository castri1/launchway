import { join } from "node:path";
import { type Environment, findRepoRoot } from "@launchway/config";
import { Duration } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import {
  AuthorizationType,
  type Integration,
  LambdaIntegration,
  Method,
  MockIntegration,
} from "aws-cdk-lib/aws-apigateway";
import { AttributeType, Table } from "aws-cdk-lib/aws-dynamodb";
import { AwsSolutionsChecks } from "cdk-nag";
import { describe, expect, it } from "vitest";
import { ProjectApi, type ProjectApiProps } from "./api.ts";
import type { ProjectStack } from "./app.ts";
import { LaunchwayChecks } from "./checks.ts";
import { nodeCode, pythonCode } from "./code.ts";
import { EventSubscription, type EventSubscriptionProps, PlatformBus } from "./events.ts";
import { ProjectFunction, VpcLambda } from "./function.ts";
import { platformParameters } from "./parameters.ts";
import { QueueWorker } from "./queue-worker.ts";
import { listSuppressions } from "./suppress.ts";
import { testApp, testEnvironments, testStack } from "./test-helpers.ts";

// libs/py/common of the repository this package is developed in: a real uv workspace member.
const repoRoot = findRepoRoot(import.meta.dirname);
const nodeHandler = join(import.meta.dirname, "fixtures/handler.ts");
const node = () => nodeCode(nodeHandler);
const python = () =>
  pythonCode(join(repoRoot, "libs/py/common"), "launchway-common", "launchway_common.handler");

/** A timeout under API Gateway's 29-second integration timeout, as API handlers need. */
const apiTimeout = Duration.seconds(10);

const orderCreated = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  required: ["orderId"],
  properties: { orderId: { type: "string" } },
  additionalProperties: false,
};

/** Resource types that must never appear: they cost a fixed amount every month. */
function expectNoFixedCostResources(template: Template): void {
  template.resourceCountIs("AWS::KMS::Key", 0);
  template.resourceCountIs("AWS::EC2::NatGateway", 0);
  template.resourceCountIs("AWS::IAM::User", 0);
  template.resourceCountIs("AWS::IAM::AccessKey", 0);
}

/** The logical ID of the SSM parameter that reads `name` during deployment. */
function ssmParameter(template: Template, name: string): string | undefined {
  const params = (template.toJSON().Parameters ?? {}) as Record<string, { Default?: string }>;
  return Object.entries(params).find(([, p]) => p.Default === name)?.[0];
}

describe("ProjectFunction", () => {
  it("runs on ARM64 with JSON logs kept one month and a role that only writes its logs", () => {
    const stack = testStack((s) => new ProjectFunction(s, "Fn", { code: node() }));
    const t = Template.fromStack(stack);
    t.hasResourceProperties("AWS::Lambda::Function", {
      Architectures: ["arm64"],
      Runtime: "nodejs26.x",
      Handler: "index.handler",
      LoggingConfig: Match.objectLike({ LogFormat: "JSON" }),
      Environment: { Variables: { NODE_OPTIONS: "--enable-source-maps" } },
    });
    t.hasResourceProperties("AWS::Logs::LogGroup", { RetentionInDays: 30 });
    t.hasResourceProperties(
      "AWS::IAM::Role",
      Match.not(Match.objectLike({ ManagedPolicyArns: Match.anyValue() })),
    );
    t.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: {
        Statement: [Match.objectLike({ Action: ["logs:CreateLogStream", "logs:PutLogEvents"] })],
      },
    });
  });

  it("alarms on any error in 5 minutes, notifies the alerts topic, and ignores missing data", () => {
    const t = Template.fromStack(testStack((s) => new ProjectFunction(s, "Fn", { code: node() })));
    const alerts = ssmParameter(t, platformParameters.alertsTopicArn);
    expect(alerts).toBeDefined();
    t.resourceCountIs("AWS::CloudWatch::Alarm", 1);
    t.hasResourceProperties("AWS::CloudWatch::Alarm", {
      Namespace: "AWS/Lambda",
      MetricName: "Errors",
      Dimensions: [{ Name: "FunctionName", Value: { Ref: Match.stringLikeRegexp("^Fn") } }],
      Statistic: "Sum",
      Period: 300,
      Threshold: 1,
      EvaluationPeriods: 1,
      ComparisonOperator: "GreaterThanOrEqualToThreshold",
      TreatMissingData: "notBreaching",
      AlarmActions: [{ Ref: alerts }],
    });
  });

  it("can turn its alarm off, and then reads no alerts topic", () => {
    const t = Template.fromStack(
      testStack((s) => new ProjectFunction(s, "Fn", { code: node(), alarms: false })),
    );
    t.resourceCountIs("AWS::CloudWatch::Alarm", 0);
    expect(ssmParameter(t, platformParameters.alertsTopicArn)).toBeUndefined();
  });

  it("uses Python 3.15 for pythonCode", () => {
    const stack = testStack((s) => new ProjectFunction(s, "Fn", { code: python() }));
    Template.fromStack(stack).hasResourceProperties("AWS::Lambda::Function", {
      Runtime: "python3.15",
      Handler: "launchway_common.handler",
      Architectures: ["arm64"],
    });
  });
});

describe("QueueWorker", () => {
  const build = (s: ProjectStack, alarms = true) =>
    new QueueWorker(s, "Invoices", { code: python(), alarms, timeout: undefined });

  it("wires an encrypted, TLS-only queue with a dead-letter queue to the function", () => {
    const t = Template.fromStack(testStack((s) => build(s)));
    t.resourceCountIs("AWS::SQS::Queue", 2);
    t.allResourcesProperties("AWS::SQS::Queue", { SqsManagedSseEnabled: true });
    t.hasResourceProperties("AWS::SQS::Queue", {
      VisibilityTimeout: 180,
      RedrivePolicy: {
        deadLetterTargetArn: { "Fn::GetAtt": [Match.stringLikeRegexp("DeadLetterQueue"), "Arn"] },
        maxReceiveCount: 3,
      },
    });
    t.hasResourceProperties("AWS::SQS::Queue", { MessageRetentionPeriod: 1209600 });
    // Every queue policy denies requests without TLS.
    t.resourceCountIs("AWS::SQS::QueuePolicy", 2);
    t.allResourcesProperties("AWS::SQS::QueuePolicy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: "Deny",
            Condition: { Bool: { "aws:SecureTransport": "false" } },
          }),
        ]),
      },
    });
    t.hasResourceProperties("AWS::Lambda::EventSourceMapping", {
      BatchSize: 10,
      FunctionResponseTypes: ["ReportBatchItemFailures"],
      EventSourceArn: { "Fn::GetAtt": [Match.stringLikeRegexp("InvoicesQueue"), "Arn"] },
    });
    t.hasResourceProperties("AWS::CloudWatch::Alarm", {
      MetricName: "ApproximateNumberOfMessagesVisible",
      Threshold: 1,
      ComparisonOperator: "GreaterThanOrEqualToThreshold",
    });
    t.hasResourceProperties("AWS::IAM::Role", {
      Description: "Runs the Lambda function Invoices/Function",
    });
    expectNoFixedCostResources(t);
  });

  it("notifies the account's alerts topic, read from SSM, when its alarm fires", () => {
    const t = Template.fromStack(testStack((s) => build(s)));
    const alerts = ssmParameter(t, platformParameters.alertsTopicArn);
    expect(alerts).toBeDefined();
    t.hasResourceProperties("AWS::CloudWatch::Alarm", { AlarmActions: [{ Ref: alerts }] });
  });

  it("has one dead-letter alarm and one function error alarm, never a second error alarm", () => {
    const t = Template.fromStack(testStack((s) => build(s)));
    t.resourceCountIs("AWS::CloudWatch::Alarm", 2);
    const metrics = Object.values(t.findResources("AWS::CloudWatch::Alarm"))
      .map((a) => (a as { Properties: { MetricName: string } }).Properties.MetricName)
      .sort();
    expect(metrics).toEqual(["ApproximateNumberOfMessagesVisible", "Errors"]);
  });

  it("can turn its alarms off, and then reads no alerts topic", () => {
    const t = Template.fromStack(testStack((s) => build(s, false)));
    t.resourceCountIs("AWS::CloudWatch::Alarm", 0);
    expect(ssmParameter(t, platformParameters.alertsTopicArn)).toBeUndefined();
  });

  it("sets the visibility timeout to six times the function timeout plus the batching window", () => {
    const t = Template.fromStack(
      testStack(
        (s) =>
          new QueueWorker(s, "Invoices", {
            code: python(),
            timeout: Duration.seconds(10),
            maxBatchingWindow: Duration.seconds(20),
          }),
      ),
    );
    t.hasResourceProperties("AWS::SQS::Queue", { VisibilityTimeout: 6 * 10 + 20 });
  });
});

describe("VpcLambda", () => {
  it("runs in the private subnets read from SSM, with its own security group", () => {
    const t = Template.fromStack(testStack((s) => new VpcLambda(s, "Worker", { code: python() })));
    const params = t.toJSON().Parameters as Record<string, { Default?: string; Type: string }>;
    const ssmDefaults = Object.values(params).map((p) => p.Default);
    expect(ssmDefaults).toEqual(
      expect.arrayContaining([platformParameters.vpcId, platformParameters.privateSubnetIds]),
    );
    t.resourceCountIs("AWS::EC2::SecurityGroup", 1);
    t.hasResourceProperties("AWS::Lambda::Function", {
      VpcConfig: {
        SubnetIds: [0, 1, 2].map(() =>
          Match.objectLike({
            "Fn::Select": Match.arrayWith([Match.objectLike({ "Fn::Split": Match.anyValue() })]),
          }),
        ),
        SecurityGroupIds: [
          { "Fn::GetAtt": [Match.stringLikeRegexp("WorkerSecurityGroup"), "GroupId"] },
        ],
      },
    });
    t.resourceCountIs("AWS::EC2::VPC", 0);
  });

  it("gets only the network-interface permissions, never logs on every resource", () => {
    const t = Template.fromStack(testStack((s) => new VpcLambda(s, "Worker", { code: python() })));
    t.hasResourceProperties(
      "AWS::IAM::Role",
      Match.not(Match.objectLike({ ManagedPolicyArns: Match.anyValue() })),
    );
    const statements = Object.values(t.findResources("AWS::IAM::Policy")).flatMap(
      (p) =>
        p.Properties.PolicyDocument.Statement as { Action: string | string[]; Resource: unknown }[],
    );
    const actions = (st: { Action: string | string[] }) => [st.Action].flat();
    const onEverything = statements.filter((st) => JSON.stringify(st.Resource) === '"*"');
    expect(onEverything.flatMap(actions).sort()).toEqual([
      "ec2:AssignPrivateIpAddresses",
      "ec2:CreateNetworkInterface",
      "ec2:DeleteNetworkInterface",
      "ec2:DescribeNetworkInterfaces",
      "ec2:DescribeSubnets",
      "ec2:UnassignPrivateIpAddresses",
    ]);
    expect(onEverything.flatMap(actions).some((a) => a.startsWith("logs:"))).toBe(false);
    // The function is created only once its role may create network interfaces.
    const policyId = Object.keys(t.findResources("AWS::IAM::Policy")).find((id) =>
      id.startsWith("WorkerVpcAccess"),
    );
    expect(policyId).toBeDefined();
    t.hasResource("AWS::Lambda::Function", { DependsOn: Match.arrayWith([policyId]) });
  });

  it("is what QueueWorker uses with inVpc", () => {
    const t = Template.fromStack(
      testStack((s) => new QueueWorker(s, "Invoices", { code: python(), inVpc: true })),
    );
    t.hasResourceProperties("AWS::Lambda::Function", { VpcConfig: Match.anyValue() });
  });
});

describe("EventSubscription", () => {
  it("subscribes a queue on the platform bus with a filter, retries, its own DLQ and role", () => {
    const t = Template.fromStack(
      testStack((s) => {
        const worker = new QueueWorker(s, "Invoices", { code: python() });
        new EventSubscription(s, "OrderCreated", {
          name: "order-created",
          filter: { source: "orders.orders-api", detailType: "OrderCreated" },
          target: { queue: worker.queue },
        });
      }),
    );
    const params = t.toJSON().Parameters as Record<string, { Default?: string }>;
    const busParam = Object.entries(params).find(
      ([, p]) => p.Default === platformParameters.eventBusArn,
    )?.[0];
    expect(busParam).toBeDefined();
    t.hasResourceProperties("AWS::EventsV2::Subscriber", {
      Name: "orders-orders-api-order-created",
      EventBusArn: { Ref: busParam },
      Type: "UNORDERED",
      StartingPosition: "POINT_IN_TIME",
      PointInTimeConfiguration: { PointType: "HORIZON" },
      FilterConfiguration: {
        Filters: [
          {
            Scope: "DATA",
            Pattern: JSON.stringify({
              source: ["orders.orders-api"],
              "detail-type": ["OrderCreated"],
            }),
          },
        ],
      },
      InvokeConfiguration: {
        TargetArn: { "Fn::GetAtt": [Match.stringLikeRegexp("InvoicesQueue"), "Arn"] },
        RoleArn: { "Fn::GetAtt": [Match.stringLikeRegexp("DeliveryRole"), "Arn"] },
      },
      RetryPolicy: { MaxRetryAttempts: 10, MaxEventAgeInSeconds: 3600, RetryStrategy: "ALL" },
      OnFailureConfiguration: {
        Arn: { "Fn::GetAtt": [Match.stringLikeRegexp("OrderCreatedDeadLetterQueue"), "Arn"] },
      },
    });
    t.hasResourceProperties("AWS::IAM::Role", {
      AssumeRolePolicyDocument: {
        Statement: [
          Match.objectLike({
            Principal: { Service: "events.amazonaws.com" },
            Condition: { StringEquals: { "aws:SourceAccount": "222222222222" } },
          }),
        ],
      },
    });
    t.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: {
        Statement: [
          {
            Action: "sqs:SendMessage",
            Effect: "Allow",
            Resource: { "Fn::GetAtt": [Match.stringLikeRegexp("InvoicesQueue"), "Arn"] },
          },
          {
            Action: "sqs:SendMessage",
            Effect: "Allow",
            Resource: {
              "Fn::GetAtt": [Match.stringLikeRegexp("OrderCreatedDeadLetterQueue"), "Arn"],
            },
          },
        ],
      },
    });
    // The worker's DLQ and function error alarms and the subscription's DLQ alarm, all notifying
    // the alerts topic.
    t.resourceCountIs("AWS::CloudWatch::Alarm", 3);
    t.allResourcesProperties("AWS::CloudWatch::Alarm", {
      AlarmActions: [{ Ref: ssmParameter(t, platformParameters.alertsTopicArn) }],
    });
  });

  it("checks batch size, retries and event age against the subscriber's limits", () => {
    const sub = (props: Partial<EventSubscriptionProps>, target: "queue" | "function" = "queue") =>
      testStack((s) => {
        const fn = new ProjectFunction(s, "Fn", { code: node() });
        const worker = new QueueWorker(s, "Worker", { code: node() });
        new EventSubscription(s, "Sub", {
          name: "order-created",
          filter: { source: "orders.orders-api", detailType: "OrderCreated" },
          target: target === "queue" ? { queue: worker.queue } : { function: fn },
          ...props,
        });
      });
    expect(() => sub({ maxBatchSize: 11 })).toThrow(
      /maxBatchSize 11 is out of range\. A queue target takes 1 to 10/,
    );
    expect(() => sub({ maxBatchSize: 10 })).not.toThrow();
    expect(() => sub({ maxBatchSize: 100 }, "function")).not.toThrow();
    expect(() => sub({ maxBatchSize: 101 }, "function")).toThrow(
      /Lambda function target takes 1 to 100/,
    );
    expect(() => sub({ maxBatchSize: 0 })).toThrow(/maxBatchSize 0/);
    expect(() => sub({ maxRetryAttempts: 186 })).toThrow(
      /maxRetryAttempts 186 is out of range\. Use a whole number from 0 to 185/,
    );
    expect(() => sub({ maxRetryAttempts: 1.5 })).toThrow(/maxRetryAttempts 1\.5/);
    expect(() => sub({ maxRetryAttempts: 0 })).not.toThrow();
    expect(() => sub({ maxEventAge: Duration.seconds(59) })).toThrow(
      /maxEventAge 59 seconds is out of range/,
    );
    expect(() => sub({ maxEventAge: Duration.hours(25) })).toThrow(
      /maxEventAge 90000 seconds is out of range/,
    );
    expect(() => sub({ maxEventAge: Duration.millis(90_500) })).toThrow(/maxEventAge/);
    expect(() => sub({ maxEventAge: Duration.hours(24) })).not.toThrow();
  });

  it("can deliver to a Lambda function", () => {
    const t = Template.fromStack(
      testStack((s) => {
        const fn = new ProjectFunction(s, "Fn", { code: node(), alarms: false });
        new EventSubscription(s, "Sub", {
          name: "order-created",
          filter: { source: ["orders.orders-api"], detailType: ["OrderCreated", "OrderCancelled"] },
          target: { function: fn },
          startFrom: "latest",
          alarms: false,
        });
      }),
    );
    t.hasResourceProperties("AWS::EventsV2::Subscriber", {
      StartingPosition: "LATEST",
      InvokeConfiguration: Match.objectLike({
        LambdaParameters: { InvocationType: "REQUEST_RESPONSE" },
      }),
    });
    t.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: "lambda:InvokeFunction",
            Resource: { "Fn::GetAtt": [Match.stringLikeRegexp("^Fn"), "Arn"] },
          }),
        ]),
      },
    });
    t.resourceCountIs("AWS::CloudWatch::Alarm", 0);
  });

  it("rejects sources and event names that break the naming rules", () => {
    const sub = (source: string, detailType: string) =>
      testStack((s) => {
        const fn = new ProjectFunction(s, "Fn", { code: node() });
        new EventSubscription(s, "Sub", {
          name: "x",
          filter: { source, detailType },
          target: { function: fn },
        });
      });
    expect(() => sub("orders", "OrderCreated")).toThrow(/<domain>\.<project>/);
    expect(() => sub("orders.orders-api", "order-created")).toThrow(/PascalCase/);
  });

  it("grants publishers events:PutEvents on the bus for their own source only, and tells them the bus and source", () => {
    const t = Template.fromStack(
      testStack((s) => {
        const fn = new ProjectFunction(s, "Fn", { code: node() });
        PlatformBus.of(s).grantPublish(fn);
      }),
    );
    t.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          {
            Action: "events:PutEvents",
            Effect: "Allow",
            Resource: { Ref: Match.stringLikeRegexp("platformeventsbusarn") },
            Condition: {
              "ForAllValues:StringEquals": { "events:source": ["orders.orders-api"] },
              Null: { "events:source": "false" },
            },
          },
        ]),
      },
    });
    // No statement allows PutEvents without the source condition.
    const statements = Object.values(t.findResources("AWS::IAM::Policy")).flatMap(
      (p) => p.Properties.PolicyDocument.Statement as { Action: unknown; Condition?: unknown }[],
    );
    const putEvents = statements.filter((st) =>
      JSON.stringify(st.Action).includes("events:PutEvents"),
    );
    expect(putEvents.length).toBeGreaterThan(0);
    expect(putEvents.every((st) => st.Condition !== undefined)).toBe(true);
    t.hasResourceProperties("AWS::Lambda::Function", {
      Environment: {
        Variables: Match.objectLike({
          EVENT_SOURCE: "orders.orders-api",
          EVENT_BUS_ARN: { Ref: Match.stringLikeRegexp("platformeventsbusarn") },
        }),
      },
    });
  });
});

describe("ProjectApi", () => {
  it("requires IAM on every route, validates bodies and allows only the configured origins", () => {
    const t = Template.fromStack(
      testStack((s) => {
        const fn = new ProjectFunction(s, "Fn", { code: node(), timeout: apiTimeout });
        const api = new ProjectApi(s, "Api", { basePath: "orders" });
        api.addRoute("POST", "/orders", fn, { body: orderCreated });
        api.addRoute("GET", "/orders/{id}", fn);
      }),
    );
    t.hasResourceProperties("AWS::ApiGateway::RestApi", {
      Name: "orders-orders-api-staging",
      EndpointConfiguration: { Types: ["REGIONAL"] },
    });
    const methods = t.findResources("AWS::ApiGateway::Method");
    const byVerb = Object.values(methods).map(
      (m) => [m.Properties.HttpMethod, m.Properties.AuthorizationType] as const,
    );
    expect(byVerb.filter(([v]) => v !== "OPTIONS").every(([, a]) => a === "AWS_IAM")).toBe(true);
    expect(byVerb.filter(([v]) => v === "OPTIONS").every(([, a]) => a === "NONE")).toBe(true);
    // The body model applies to every content type: API Gateway skips validation when no
    // content type matches.
    const model = { Ref: Match.stringLikeRegexp("BodyPOSTorders") };
    t.hasResourceProperties("AWS::ApiGateway::Method", {
      HttpMethod: "POST",
      RequestValidatorId: { Ref: Match.stringLikeRegexp("Validator") },
      RequestModels: { "application/json": model, $default: model },
    });
    t.hasResourceProperties("AWS::ApiGateway::Model", {
      ContentType: "application/json",
      Schema: { ...orderCreated, $schema: "http://json-schema.org/draft-04/schema#" },
    });
    t.hasResourceProperties("AWS::ApiGateway::RequestValidator", {
      ValidateRequestBody: true,
      ValidateRequestParameters: true,
    });
    t.hasResourceProperties("AWS::ApiGateway::Stage", {
      StageName: "staging",
      AccessLogSetting: Match.objectLike({ DestinationArn: Match.anyValue() }),
      MethodSettings: [
        Match.objectLike({
          LoggingLevel: "ERROR",
          DataTraceEnabled: false,
          ThrottlingRateLimit: 50,
          ThrottlingBurstLimit: 100,
        }),
      ],
    });
    // CORS answers only the configured origins.
    const options = Object.values(methods).find((m) => m.Properties.HttpMethod === "OPTIONS");
    const corsHeaders = JSON.stringify(options?.Properties.Integration);
    expect(corsHeaders).toContain("https://backoffice.example.com");
    expect(corsHeaders).toContain("https://partners.example.com");
    expect(corsHeaders).not.toContain("'*'");
    // Staging has no DNS domain and WAF off.
    t.resourceCountIs("AWS::ApiGatewayV2::ApiMapping", 0);
    t.resourceCountIs("AWS::WAFv2::WebACLAssociation", 0);
    t.resourceCountIs("AWS::ApiGateway::Account", 0);
    expectNoFixedCostResources(t);
  });

  it("maps itself on the custom domain and attaches the WAF rules when prod turns them on", () => {
    const t = Template.fromStack(
      testStack((s) => {
        const fn = new ProjectFunction(s, "Fn", { code: node(), timeout: apiTimeout });
        new ProjectApi(s, "Api", { basePath: "orders/invoices" }).addRoute("GET", "/", fn);
      }, "prod"),
    );
    const params = t.toJSON().Parameters as Record<string, { Default?: string }>;
    const ref = (name: string) => Object.entries(params).find(([, p]) => p.Default === name)?.[0];
    t.hasResourceProperties("AWS::ApiGatewayV2::ApiMapping", {
      ApiMappingKey: "orders/invoices",
      DomainName: { Ref: ref(platformParameters.apiDomainName) },
      Stage: "prod",
    });
    t.hasResourceProperties("AWS::WAFv2::WebACLAssociation", {
      WebACLArn: { Ref: ref(platformParameters.wafApiAclArn) },
    });
    // No CORS in prod: its allowedOrigins is empty.
    const verbs = Object.values(t.findResources("AWS::ApiGateway::Method")).map(
      (m) => m.Properties.HttpMethod,
    );
    expect(verbs).toEqual(["GET"]);
  });

  it("uses the WAF and the API domain only once the project switches are on (a second pull request)", () => {
    // Pull request 1: the account resources are switched on, the project switches are not.
    const prod = testEnvironments[1] as Environment;
    const accountOnly: Environment = { ...prod, projectApis: undefined };
    const build = (s: ProjectStack) => {
      const fn = new ProjectFunction(s, "Fn", { code: node(), timeout: apiTimeout });
      new ProjectApi(s, "Api", { basePath: "orders" }).addRoute("GET", "/", fn);
    };
    const synthProd = (env: Environment) => {
      const stack = testApp(build, {
        only: "prod",
        config: { environments: [testEnvironments[0] as Environment, env] },
      }).stacks[0];
      if (!stack) throw new Error("no stack");
      return Template.fromStack(stack);
    };
    for (const env of [accountOnly, { ...prod, projectApis: { attachWaf: false } }]) {
      const t = synthProd(env);
      expect(env.security.waf).toBe("standard");
      expect(env.dnsDomain).toBeDefined();
      t.resourceCountIs("AWS::WAFv2::WebACLAssociation", 0);
      t.resourceCountIs("AWS::ApiGatewayV2::ApiMapping", 0);
      const read = JSON.stringify(t.toJSON().Parameters);
      expect(read).not.toContain(platformParameters.wafApiAclArn);
      expect(read).not.toContain(platformParameters.apiDomainName);
    }
    // Pull request 2: each switch adds only its own resource.
    const waf = synthProd({ ...prod, projectApis: { attachWaf: true } });
    waf.resourceCountIs("AWS::WAFv2::WebACLAssociation", 1);
    waf.resourceCountIs("AWS::ApiGatewayV2::ApiMapping", 0);
    const domain = synthProd({ ...prod, projectApis: { mapToDomain: true } });
    domain.resourceCountIs("AWS::WAFv2::WebACLAssociation", 0);
    domain.resourceCountIs("AWS::ApiGatewayV2::ApiMapping", 1);
  });

  it("requires a base path", () => {
    expect(() =>
      testStack((s) => new ProjectApi(s, "Api", undefined as unknown as ProjectApiProps)),
    ).toThrow(/basePath is required, such as \{ basePath: "orders" \}/);
    expect(() =>
      testStack((s) => new ProjectApi(s, "Api", {} as unknown as ProjectApiProps)),
    ).toThrow(/basePath is required/);
  });

  it("adds the CORS header to API Gateway's own errors and gives handlers the allowed origins", () => {
    const t = Template.fromStack(
      testStack((s) => {
        const fn = new ProjectFunction(s, "Fn", { code: node(), timeout: apiTimeout });
        new ProjectApi(s, "Api", { basePath: "orders" }).addRoute("GET", "/{id}", fn);
      }),
    );
    for (const type of ["DEFAULT_4XX", "DEFAULT_5XX"]) {
      // Staging allows two origins: a gateway response can only echo the request's.
      t.hasResourceProperties("AWS::ApiGateway::GatewayResponse", {
        ResponseType: type,
        ResponseParameters: {
          "gatewayresponse.header.Access-Control-Allow-Origin": "method.request.header.Origin",
          "gatewayresponse.header.Vary": "'Origin'",
        },
      });
    }
    t.hasResourceProperties("AWS::Lambda::Function", {
      Environment: {
        Variables: Match.objectLike({
          ALLOWED_ORIGINS: "https://backoffice.example.com,https://partners.example.com",
        }),
      },
    });

    // One allowed origin: the gateway responses name it.
    const [staging] = testEnvironments;
    const single = testApp(
      (s) => {
        const fn = new ProjectFunction(s, "Fn", { code: node(), timeout: apiTimeout });
        new ProjectApi(s, "Api", { basePath: "orders" }).addRoute("GET", "/", fn);
      },
      {
        only: "staging",
        config: {
          environments: [
            { ...(staging as Environment), allowedOrigins: ["https://backoffice.example.com"] },
          ],
        },
      },
    ).stacks[0] as ProjectStack;
    Template.fromStack(single).hasResourceProperties("AWS::ApiGateway::GatewayResponse", {
      ResponseType: "DEFAULT_4XX",
      ResponseParameters: Match.objectLike({
        "gatewayresponse.header.Access-Control-Allow-Origin": "'https://backoffice.example.com'",
      }),
    });

    // Prod allows no origins: no CORS anywhere, and an empty list for the handlers.
    const prod = Template.fromStack(
      testStack((s) => {
        const fn = new ProjectFunction(s, "Fn", { code: node(), timeout: apiTimeout });
        new ProjectApi(s, "Api", { basePath: "orders" }).addRoute("GET", "/", fn);
      }, "prod"),
    );
    prod.resourceCountIs("AWS::ApiGateway::GatewayResponse", 0);
    prod.hasResourceProperties("AWS::Lambda::Function", {
      Environment: { Variables: Match.objectLike({ ALLOWED_ORIGINS: "" }) },
    });
  });

  it("lets only the CORS preflight mock skip authorization: a hand-made OPTIONS needs a reason", () => {
    const optionsTo = (integration: (fn: ProjectFunction) => Integration) =>
      testStack((s) => {
        const fn = new ProjectFunction(s, "Fn", { code: node(), timeout: apiTimeout });
        const api = new ProjectApi(s, "Api", { basePath: "orders" });
        api.restApi.root
          .addResource("x")
          .addMethod("OPTIONS", integration(fn), { authorizationType: AuthorizationType.NONE });
        api.addRoute("GET", "/y", fn);
      }, "prod");
    expect(() =>
      Template.fromStack(optionsTo((fn) => new LambdaIntegration(fn, { allowTestInvoke: false }))),
    ).toThrow(/OPTIONS \/x has no authorization/);
    expect(() =>
      Template.fromStack(
        optionsTo(
          () =>
            new MockIntegration({
              requestTemplates: { "application/json": "{ statusCode: 200 }" },
              integrationResponses: [{ statusCode: "200" }],
            }),
        ),
      ),
    ).toThrow(/OPTIONS \/x has no authorization/);
  });

  it("allows in the preflight every header a route declares, added after the API, with the defaults", () => {
    // Staging sets allowedOrigins, so every resource gets a preflight (OPTIONS) method.
    const t = Template.fromStack(
      testStack((s) => {
        const fn = new ProjectFunction(s, "Fn", { code: node(), timeout: apiTimeout });
        const api = new ProjectApi(s, "Api", { basePath: "orders" });
        api.addRoute("GET", "/{id}", fn);
        api.addRoute("POST", "/", fn, {
          requestParameters: {
            "method.request.header.Idempotency-Key": true,
            "method.request.querystring.dryRun": false,
            // Already a default header, in another case: listed once.
            "method.request.header.content-type": false,
          },
        });
        // A method added without addRoute() counts too.
        api.restApi.root.addResource("raw").addMethod("GET", undefined, {
          requestParameters: { "method.request.header.X-Correlation-Id": false },
        });
      }),
    );
    const preflights = Object.values(t.findResources("AWS::ApiGateway::Method")).filter(
      (m) => m.Properties.HttpMethod === "OPTIONS",
    );
    // The root, /{id} and /raw.
    expect(preflights).toHaveLength(3);
    for (const preflight of preflights) {
      const [response] = preflight.Properties.Integration.IntegrationResponses;
      expect(
        response.ResponseParameters["method.response.header.Access-Control-Allow-Headers"],
      ).toBe(
        "'Content-Type,X-Amz-Date,Authorization,X-Api-Key,X-Amz-Security-Token,X-Amz-User-Agent,Idempotency-Key,X-Correlation-Id'",
      );
    }
  });

  it("treats a hand-made OPTIONS mock as a preflight only when it returns an allowed origin, never '*'", () => {
    const optionsMock = (allowOrigin: string, template?: string) =>
      testStack((s) => {
        const api = new ProjectApi(s, "Api", { basePath: "orders" });
        // Staging already has a preflight on every resource; add a second OPTIONS method by hand.
        new Method(api.restApi.root, "HandMadeOptions", {
          resource: api.restApi.root.addResource("x"),
          httpMethod: "OPTIONS",
          integration: new MockIntegration({
            requestTemplates: { "application/json": "{ statusCode: 200 }" },
            integrationResponses: [
              {
                statusCode: "204",
                responseParameters: {
                  "method.response.header.Access-Control-Allow-Origin": allowOrigin,
                },
                ...(template ? { responseTemplates: { "application/json": template } } : {}),
              },
            ],
          }),
          options: { authorizationType: AuthorizationType.NONE },
        });
      });
    expect(() => Template.fromStack(optionsMock("'*'"))).toThrow(
      /OPTIONS \/x has no authorization/,
    );
    expect(() => Template.fromStack(optionsMock("'https://evil.example.com'"))).toThrow(
      /OPTIONS \/x has no authorization/,
    );
    // An allowed origin, but a template that echoes any origin.
    expect(() =>
      Template.fromStack(
        optionsMock(
          "'https://backoffice.example.com'",
          "#set($context.responseOverride.header.Access-Control-Allow-Origin = $input.params().header.get('Origin'))",
        ),
      ),
    ).toThrow(/OPTIONS \/x has no authorization/);
    // An allowed origin, as the pattern's own preflight returns it.
    expect(() => Template.fromStack(optionsMock("'https://backoffice.example.com'"))).not.toThrow();
  });

  it("alarms on the stage's 5XX errors, notifies the alerts topic, and can turn it off", () => {
    const t = Template.fromStack(
      testStack((s) => {
        const fn = new ProjectFunction(s, "Fn", { code: node(), timeout: apiTimeout });
        new ProjectApi(s, "Api", { basePath: "orders" }).addRoute("GET", "/", fn);
      }),
    );
    t.resourceCountIs("AWS::CloudWatch::Alarm", 2);
    t.hasResourceProperties("AWS::CloudWatch::Alarm", {
      Namespace: "AWS/ApiGateway",
      MetricName: "5XXError",
      Dimensions: Match.arrayWith([
        { Name: "ApiName", Value: "orders-orders-api-staging" },
        // The stage's name (staging), through a reference to the stage.
        { Name: "Stage", Value: { Ref: Match.stringLikeRegexp("^ApiDeploymentStagestaging") } },
      ]),
      Statistic: "Sum",
      Period: 300,
      Threshold: 1,
      EvaluationPeriods: 1,
      ComparisonOperator: "GreaterThanOrEqualToThreshold",
      TreatMissingData: "notBreaching",
      AlarmActions: [{ Ref: ssmParameter(t, platformParameters.alertsTopicArn) }],
    });

    const off = Template.fromStack(
      testStack((s) => {
        const fn = new ProjectFunction(s, "Fn", {
          code: node(),
          timeout: apiTimeout,
          alarms: false,
        });
        new ProjectApi(s, "Api", { basePath: "orders", alarms: false }).addRoute("GET", "/", fn);
      }),
    );
    off.resourceCountIs("AWS::CloudWatch::Alarm", 0);
    expect(ssmParameter(off, platformParameters.alertsTopicArn)).toBeUndefined();
  });

  it("rejects a Lambda handler whose timeout reaches API Gateway's 29-second limit", () => {
    const route = (timeout?: Duration) => () =>
      testStack((s) => {
        const fn = new ProjectFunction(s, "Fn", { code: node(), ...(timeout ? { timeout } : {}) });
        new ProjectApi(s, "Api", { basePath: "orders" }).addRoute("GET", "/{id}", fn);
      });
    // ProjectFunction's default (30 seconds) is too long for an API.
    expect(route()).toThrow(
      /GET \/\{id\}: the Lambda function orders-orders-api-staging\/Fn has a 30-second timeout, but API Gateway waits at most 29 seconds/,
    );
    expect(route(Duration.seconds(29))).toThrow(/has a 29-second timeout/);
    expect(route(Duration.minutes(1))).toThrow(/has a 60-second timeout/);
    expect(route(Duration.seconds(28))).not.toThrow();
    expect(route(apiTimeout)).not.toThrow();
  });

  it("rejects a base path outside the project's domain", () => {
    expect(() => testStack((s) => new ProjectApi(s, "Api", { basePath: "billing" }))).toThrow(
      /outside the domain "orders"/,
    );
    expect(() => testStack((s) => new ProjectApi(s, "Api", { basePath: "orders-x" }))).toThrow(
      /outside the domain/,
    );
  });

  it("makes a route public only with a reason, and fails synthesis for a method added without one", () => {
    const stack = testStack((s) => {
      const fn = new ProjectFunction(s, "Fn", { code: node(), timeout: apiTimeout });
      const api = new ProjectApi(s, "Api", { basePath: "orders" });
      api.addRoute("GET", "/health", fn, {
        public: { reason: "Health check for uptime monitoring; returns no data." },
      });
    });
    const t = Template.fromStack(stack);
    t.hasResourceProperties("AWS::ApiGateway::Method", {
      HttpMethod: "GET",
      AuthorizationType: "NONE",
    });

    const bad = testStack((s) => {
      const fn = new ProjectFunction(s, "Fn", { code: node(), timeout: apiTimeout });
      const api = new ProjectApi(s, "Api", { basePath: "orders" });
      api.restApi.root.addResource("open").addMethod("GET", undefined, {
        authorizationType: "NONE" as never,
      });
      void fn;
    });
    expect(() => Template.fromStack(bad)).toThrow(/GET \/open has no authorization/);
  });
});

describe("a project using every pattern", () => {
  it("passes cdk-nag with no unsuppressed errors, and lists every suppression", () => {
    const { app, stacks } = testApp((s) => {
      const table = new Table(s, "Orders", {
        partitionKey: { name: "id", type: AttributeType.STRING },
        pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      });
      const apiFn = new ProjectFunction(s, "ApiHandler", { code: node(), timeout: apiTimeout });
      table.grantReadWriteData(apiFn);
      PlatformBus.of(s).grantPublish(apiFn);
      const api = new ProjectApi(s, "Api", { basePath: "orders" });
      api.addRoute("POST", "/orders", apiFn, { body: orderCreated });
      api.addRoute("GET", "/orders/{id}", apiFn);

      const worker = new QueueWorker(s, "Invoices", { code: python(), inVpc: true });
      new EventSubscription(s, "OrderCreated", {
        name: "order-created",
        filter: { source: "orders.orders-api", detailType: "OrderCreated" },
        target: { queue: worker.queue },
      });
      new VpcLambda(s, "Reports", { code: python() });
    });

    // Synthesis runs cdk-nag and the Launchway checks; an error would throw here.
    const assembly = app.synth();
    expect(assembly.stacks.map((s) => s.stackName).sort()).toEqual([
      "orders-orders-api-prod",
      "orders-orders-api-staging",
    ]);

    for (const stack of stacks) {
      const nag = new AwsSolutionsChecks().validateScope(stack);
      const launchway = new LaunchwayChecks().validateScope(stack);
      const errors = [...nag.violations, ...launchway.violations].filter(
        (v) => v.severity === "error",
      );
      expect(errors).toEqual([]);
      const warnings = [...nag.violations, ...launchway.violations].map(
        (v) => `${v.ruleName} (${v.violatingResources.length})`,
      );
      console.log(
        `${stack.stackName}: cdk-nag errors: 0; warnings: ${warnings.join(", ") || "none"}`,
      );
      expectNoFixedCostResources(Template.fromStack(stack));
    }
    const suppressions = listSuppressions(stacks[0] as ProjectStack);
    console.log(
      `Suppressions in ${stacks[0]?.stackName}:\n${suppressions
        .map((s) => `- ${s.ruleId} at ${s.path}: ${s.reason}`)
        .join("\n")}`,
    );
    expect(suppressions.every((s) => s.reason.length >= 20)).toBe(true);
  });
});
