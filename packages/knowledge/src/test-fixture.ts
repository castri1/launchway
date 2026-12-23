// A small repository in a temporary folder, for the tests: domain `shop` with a TypeScript
// API (`cart-api`, publishes ItemAdded, reads the domain's feature flags), a Python worker
// (`mailer`, subscribes to it), and the domain's infra (`shop-infra`, deploys the flags).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll } from "vitest";
import type { GenerateInput, NxGraph } from "./generate.ts";

/** The repositories `createFixtureRepo()` made in this test file, removed after it. */
const temporary: string[] = [];
afterAll(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});

export const FIXTURE_GRAPH: NxGraph = {
  nodes: [
    {
      name: "cart-api",
      root: "domains/shop/projects/cart-api/app",
      tags: ["domain:shop", "type:project"],
    },
    {
      name: "cart-api-infra",
      root: "domains/shop/projects/cart-api/infra",
      tags: ["domain:shop", "type:project"],
    },
    {
      name: "mailer",
      root: "domains/shop/projects/mailer/app",
      tags: ["domain:shop", "type:project"],
    },
    {
      name: "mailer-infra",
      root: "domains/shop/projects/mailer/infra",
      tags: ["domain:shop", "type:project"],
    },
    {
      name: "shop-infra",
      root: "domains/shop/infra",
      tags: ["domain:shop", "type:project"],
    },
    {
      name: "@shop/contracts",
      root: "domains/shop/libs/contracts",
      tags: ["domain:shop", "type:contracts"],
    },
    {
      name: "@launchway/cdk-patterns",
      root: "packages/cdk-patterns",
      tags: ["scope:global", "type:lib"],
    },
  ],
  dependencies: [
    { source: "cart-api", target: "@shop/contracts" },
    { source: "cart-api-infra", target: "cart-api" },
    { source: "cart-api-infra", target: "@launchway/cdk-patterns" },
    { source: "mailer-infra", target: "mailer" },
    { source: "mailer-infra", target: "@launchway/cdk-patterns" },
  ],
};

const tags = (env: string, project: string) => [
  { Key: "domain", Value: "shop" },
  { Key: "environment", Value: env },
  { Key: "project", Value: project },
];

const flagParameter = (id: string) => `SsmParameterValuedomainsshopflags${id}Parameter`;

function cartTemplate(env: string) {
  return {
    Parameters: {
      [flagParameter("applicationid")]: {
        Type: "AWS::SSM::Parameter::Value<String>",
        Default: "/domains/shop/flags/application-id",
      },
      [flagParameter("environmentid")]: {
        Type: "AWS::SSM::Parameter::Value<String>",
        Default: "/domains/shop/flags/environment-id",
      },
      [flagParameter("profileid")]: {
        Type: "AWS::SSM::Parameter::Value<String>",
        Default: "/domains/shop/flags/profile-id",
      },
    },
    Resources: {
      Items1: {
        Type: "AWS::DynamoDB::Table",
        Properties: {
          AttributeDefinitions: [{ AttributeName: "id", AttributeType: "S" }],
          KeySchema: [{ AttributeName: "id", KeyType: "HASH" }],
          ...(env === "prod" ? { DeletionProtectionEnabled: true } : {}),
          Tags: tags(env, "cart-api"),
        },
      },
      AddRole1: { Type: "AWS::IAM::Role", Properties: {} },
      AddPolicy1: {
        Type: "AWS::IAM::Policy",
        Properties: {
          Roles: [{ Ref: "AddRole1" }],
          PolicyDocument: {
            Statement: [
              {
                Effect: "Allow",
                Action: ["dynamodb:PutItem"],
                Resource: [{ "Fn::GetAtt": ["Items1", "Arn"] }],
              },
              { Effect: "Allow", Action: "events:PutEvents", Resource: { Ref: "BusArnParameter" } },
              {
                Effect: "Allow",
                Action: ["appconfig:StartConfigurationSession", "appconfig:GetLatestConfiguration"],
                Resource: {
                  "Fn::Join": [
                    "",
                    [
                      "arn:aws:appconfig:us-east-1:111111111111:application/",
                      { Ref: flagParameter("applicationid") },
                      "/environment/",
                      { Ref: flagParameter("environmentid") },
                      "/configuration/",
                      { Ref: flagParameter("profileid") },
                    ],
                  ],
                },
              },
            ],
          },
        },
      },
      AddItem1: {
        Type: "AWS::Lambda::Function",
        Properties: {
          Architectures: ["arm64"],
          Handler: "index.addItem",
          Runtime: "nodejs26.x",
          Role: { "Fn::GetAtt": ["AddRole1", "Arn"] },
          Environment: {
            Variables: {
              TABLE_NAME: { Ref: "Items1" },
              EVENT_SOURCE: "shop.cart-api",
              LAUNCHWAY_FLAGS_APPLICATION: { Ref: flagParameter("applicationid") },
              LAUNCHWAY_FLAGS_ENVIRONMENT: { Ref: flagParameter("environmentid") },
              LAUNCHWAY_FLAGS_PROFILE: { Ref: flagParameter("profileid") },
            },
          },
        },
      },
      Api1: { Type: "AWS::ApiGateway::RestApi", Properties: { Name: `shop-cart-api-${env}` } },
      ApiItems1: {
        Type: "AWS::ApiGateway::Resource",
        Properties: {
          ParentId: { "Fn::GetAtt": ["Api1", "RootResourceId"] },
          PathPart: "items",
          RestApiId: { Ref: "Api1" },
        },
      },
      ApiItemsPost1: {
        Type: "AWS::ApiGateway::Method",
        Properties: {
          HttpMethod: "POST",
          AuthorizationType: "AWS_IAM",
          ResourceId: { Ref: "ApiItems1" },
          RestApiId: { Ref: "Api1" },
          RequestModels: { "application/json": { Ref: "Model1" } },
          Integration: {
            Type: "AWS_PROXY",
            Uri: {
              "Fn::Join": ["", ["arn:", { "Fn::GetAtt": ["AddItem1", "Arn"] }, "/invocations"]],
            },
          },
        },
      },
      ApiItemsOptions1: {
        Type: "AWS::ApiGateway::Method",
        Properties: {
          HttpMethod: "OPTIONS",
          AuthorizationType: "NONE",
          ResourceId: { Ref: "ApiItems1" },
          RestApiId: { Ref: "Api1" },
          Integration: { Type: "MOCK" },
        },
      },
    },
  };
}

const ack = (rule: string, reason: string, trace: string[]) => ({
  type: "aws:cdk:acknowledged-rules",
  data: { [`Annotation::${rule}`]: reason },
  trace,
});

/** The entry suppress() writes next to its acknowledgement: its call stack, the caller first. */
const site = (rule: string, frames: string[]) => ({
  type: "launchway:suppression-site",
  data: { rule, frames },
});

/**
 * How `@launchway/cdk-patterns` was there when the stacks were synthesized:
 * - `workspace`: from source in the repository (Launchway's own), so CDK's traces show it;
 * - `installed`: from `node_modules`, so CDK's traces fold its frames into one line, and
 *   suppress() recorded its call site;
 * - `installed-without-sites`: the same, from a version whose suppress() recorded none (0.1.0).
 */
export type PatternsShape = "workspace" | "installed" | "installed-without-sites";

function cartMetadata(root: string, env: string, shift: number, shape: PatternsShape) {
  const stack = `shop-cart-api-${env}`;
  const id = (constructPath: string, logicalId: string) => ({
    [`/${stack}/${constructPath}`]: [{ type: "aws:cdk:logicalId", data: logicalId }],
  });
  const stackFile = `${root}/domains/shop/projects/cart-api/infra/src/stack.ts`;
  const installed = `${root}/node_modules/.pnpm/@launchway+cdk-patterns@0.2.0_aws-cdk-lib@2.279.0/node_modules/@launchway/cdk-patterns/dist`;
  const suppressions = (
    rule: string,
    reason: string,
    viaPattern: boolean,
    stackLine: number,
  ): object[] => {
    if (shape === "workspace") {
      return [
        ack(rule, reason, [
          "    ...Validations.acknowledge in .pnpm...",
          `    at suppress (file://${root}/packages/cdk-patterns/src/suppress.ts:32:25)`,
          ...(viaPattern
            ? [
                `    at new ProjectApi (file://${root}/packages/cdk-patterns/src/api.ts:${146 + shift}:5)`,
              ]
            : []),
          `    at Object.build (file://${stackFile}:${stackLine}:15)`,
        ]),
      ];
    }
    const folded = viaPattern ? "new ProjectApi in .pnpm" : "suppress in .pnpm";
    return [
      ack(rule, reason, [
        `    ...Validations.acknowledge, ${folded}...`,
        `    at Object.build (file://${stackFile}:${stackLine}:15)`,
      ]),
      ...(shape === "installed"
        ? [
            site(rule, [
              ...(viaPattern ? [`${installed}/api.js:${146 + shift}`] : []),
              `${stackFile}:${stackLine}`,
              `${installed}/app.js:223`,
            ]),
          ]
        : []),
    ];
  };
  return {
    ...id("Items/Resource", "Items1"),
    ...id("AddItem/Resource", "AddItem1"),
    ...id("AddItemRole/Resource", "AddRole1"),
    ...id("Api/Api/Resource", "Api1"),
    ...id("Api/Api/Default/items/Resource", "ApiItems1"),
    ...id("Api/Api/Default/items/POST/Resource", "ApiItemsPost1"),
    [`/${stack}/Api`]: suppressions(
      "AwsSolutions-COG4",
      "IAM authorization is the default in this repository.",
      true,
      3 + shift,
    ),
    ...(env === "staging"
      ? {
          [`/${stack}/Items`]: suppressions(
            "AwsSolutions-DDB3",
            "Staging data can be recreated.",
            false,
            5 + shift,
          ),
        }
      : {}),
  };
}

function mailerTemplate(env: string) {
  return {
    Resources: {
      Queue1: {
        Type: "AWS::SQS::Queue",
        Properties: { RedrivePolicy: { deadLetterTargetArn: { "Fn::GetAtt": ["Dlq1", "Arn"] } } },
      },
      Dlq1: { Type: "AWS::SQS::Queue", Properties: {} },
      SubDlq1: { Type: "AWS::SQS::Queue", Properties: {} },
      FnRole1: { Type: "AWS::IAM::Role", Properties: {} },
      FnPolicy1: {
        Type: "AWS::IAM::Policy",
        Properties: {
          Roles: [{ Ref: "FnRole1" }],
          PolicyDocument: {
            Statement: [
              {
                Effect: "Allow",
                Action: ["sqs:ReceiveMessage", "sqs:DeleteMessage"],
                Resource: { "Fn::GetAtt": ["Queue1", "Arn"] },
              },
            ],
          },
        },
      },
      Fn1: {
        Type: "AWS::Lambda::Function",
        Properties: {
          Handler: "mailer.handler.handle",
          Runtime: "python3.15",
          Architectures: ["arm64"],
          Role: { "Fn::GetAtt": ["FnRole1", "Arn"] },
          VpcConfig: { SubnetIds: [] },
        },
      },
      Mapping1: {
        Type: "AWS::Lambda::EventSourceMapping",
        Properties: {
          FunctionName: { Ref: "Fn1" },
          EventSourceArn: { "Fn::GetAtt": ["Queue1", "Arn"] },
        },
      },
      Sub1: {
        Type: "AWS::EventsV2::Subscriber",
        Properties: {
          Name: "shop-mailer-item-added",
          FilterConfiguration: {
            Filters: [
              {
                Scope: "DATA",
                Pattern: JSON.stringify({
                  source: ["shop.cart-api"],
                  "detail-type": ["ItemAdded"],
                }),
              },
            ],
          },
          InvokeConfiguration: { TargetArn: { "Fn::GetAtt": ["Queue1", "Arn"] } },
          OnFailureConfiguration: { Arn: { "Fn::GetAtt": ["SubDlq1", "Arn"] } },
          RetryPolicy: { MaxRetryAttempts: 10 },
          Tags: tags(env, "mailer"),
        },
      },
      Alarm1: {
        Type: "AWS::CloudWatch::Alarm",
        Properties: {
          Namespace: "AWS/SQS",
          MetricName: "ApproximateNumberOfMessagesVisible",
          Dimensions: [{ Name: "QueueName", Value: { "Fn::GetAtt": ["Dlq1", "QueueName"] } }],
        },
      },
    },
  };
}

function mailerMetadata(env: string) {
  const stack = `shop-mailer-${env}`;
  const entries: [string, string][] = [
    ["Worker/Queue/Resource", "Queue1"],
    ["Worker/DeadLetterQueue/Resource", "Dlq1"],
    ["Worker/Function/Resource", "Fn1"],
    ["Worker/FunctionRole/Resource", "FnRole1"],
    ["ItemAdded/Subscriber", "Sub1"],
    ["ItemAdded/DeadLetterQueue/Resource", "SubDlq1"],
    ["Worker/DeadLetterAlarm/Resource", "Alarm1"],
  ];
  return Object.fromEntries(
    entries.map(([p, logicalId]) => [
      `/${stack}/${p}`,
      [{ type: "aws:cdk:logicalId", data: logicalId }],
    ]),
  );
}

const FLAGS = {
  flags: {
    "bulk-add": {
      description: "POST /items accepts several items at once.",
      environments: { staging: true, prod: false },
    },
    "gift-wrap": { description: "Items can be gift-wrapped.", environments: {} },
  },
};

/** The domain's infra, as DomainFlags synthesizes it: the flags' values for one environment. */
function shopInfraTemplate(env: string, deployFlags: boolean) {
  if (!deployFlags) return { Resources: {} };
  const names = Object.keys(FLAGS.flags).sort() as (keyof typeof FLAGS.flags)[];
  const content = {
    version: "1",
    flags: Object.fromEntries(
      names.map((name) => [name, { name, description: FLAGS.flags[name].description }]),
    ),
    values: Object.fromEntries(
      names.map((name) => [
        name,
        {
          enabled: (FLAGS.flags[name].environments as Record<string, boolean>)[env] === true,
        },
      ]),
    ),
  };
  return {
    Resources: {
      App1: { Type: "AWS::AppConfig::Application", Properties: { Name: "shop" } },
      Profile1: {
        Type: "AWS::AppConfig::ConfigurationProfile",
        Properties: {
          ApplicationId: { Ref: "App1" },
          LocationUri: "hosted",
          Name: "feature-flags",
          Type: "AWS.AppConfig.FeatureFlags",
        },
      },
      Version1: {
        Type: "AWS::AppConfig::HostedConfigurationVersion",
        Properties: {
          ApplicationId: { Ref: "App1" },
          ConfigurationProfileId: { Ref: "Profile1" },
          Content: JSON.stringify(content),
          ContentType: "application/json",
        },
      },
    },
  };
}

function shopInfraMetadata(env: string) {
  const stack = `shop-infra-${env}`;
  return {
    [`/${stack}/Flags/FeatureFlags/ConfigurationProfile`]: [
      { type: "aws:cdk:logicalId", data: "Profile1" },
    ],
  };
}

const OPENAPI = `openapi: 3.0.3
info: { title: cart-api, version: 1.0.0 }
servers:
  - url: https://api.example.com/shop/cart
paths:
  /items:
    post:
      operationId: addItem
      summary: Adds an item.
      responses: { "201": { description: Added. } }
  /items/{id}:
    get:
      operationId: getItem
      summary: Returns one item.
      responses: { "200": { description: The item. } }
`;

/** Writes the fixture repository and returns what generateCatalog() needs to read it. */
/**
 * `lineShift` adds that many lines to the top of the stack file and moves every line number in
 * the recorded stack traces by as much, as synthesizing after an unrelated edit would.
 */
/** `deployFlags: false` leaves the feature-flags profile out of the domain infra's templates. */
/** `patterns` is how `@launchway/cdk-patterns` was there at synthesis (`PatternsShape`). */
/**
 * `traceRoot` records the stack traces as if synthesized in another checkout at that folder, as a
 * `cdk.out` that Nx restores from its cache can be.
 */
export function createFixtureRepo(
  options: {
    synthesized?: boolean;
    lineShift?: number;
    deployFlags?: boolean;
    traceRoot?: string;
    patterns?: PatternsShape;
  } = {},
): GenerateInput {
  const shift = options.lineShift ?? 0;
  const root = mkdtempSync(path.join(tmpdir(), "knowledge-"));
  temporary.push(root);
  const write = (file: string, content: unknown) => {
    const full = path.join(root, file);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, typeof content === "string" ? content : JSON.stringify(content, null, 2));
  };
  write(
    ".github/CODEOWNERS",
    "/domains/shop/ @acme/shop\n/domains/shop/libs/contracts/ @acme/shop-contracts\n*iam* @acme/platform\n",
  );
  write("domains/shop/AGENTS.md", "# shop\n");
  write("domains/shop/libs/contracts/package.json", {
    name: "@shop/contracts",
    exports: { ".": { default: "./src/index.ts" } },
  });
  write("domains/shop/libs/contracts/events/item-added.schema.json", {
    title: "ItemAdded",
    type: "object",
  });
  write("domains/shop/projects/cart-api/app/package.json", { name: "@shop/cart-api" });
  write("domains/shop/projects/cart-api/app/openapi.yaml", OPENAPI);
  write("domains/shop/projects/cart-api/infra/main.ts", "");
  write(
    "domains/shop/projects/cart-api/infra/src/stack.ts",
    `${"// unrelated line\n".repeat(shift)}` +
      'export function build(stack) {\n  const table = new Table(stack, "Items");\n  const api = new ProjectApi(stack, "Api", { basePath: "shop/cart" });\n  suppress(table, "AwsSolutions-DDB3", "…");\n}\n',
  );
  write("packages/cdk-patterns/src/suppress.ts", "export function suppress() {}\n");
  write("packages/cdk-patterns/src/api.ts", "export class ProjectApi {}\n");
  write("domains/shop/projects/mailer/app/pyproject.toml", '[project]\nname = "shop-mailer"\n');
  write("domains/shop/projects/mailer/infra/main.ts", "");
  write("domains/shop/infra/main.ts", "");
  write("domains/shop/infra/flags.json", FLAGS);
  if (options.synthesized ?? true) {
    const deployFlags = options.deployFlags ?? true;
    for (const [folder, prefix, template, metadata] of [
      [
        "domains/shop/projects/cart-api/infra",
        "shop-cart-api",
        cartTemplate,
        (env: string) =>
          cartMetadata(options.traceRoot ?? root, env, shift, options.patterns ?? "workspace"),
      ],
      ["domains/shop/projects/mailer/infra", "shop-mailer", mailerTemplate, mailerMetadata],
      [
        "domains/shop/infra",
        "shop-infra",
        (env: string) => shopInfraTemplate(env, deployFlags),
        shopInfraMetadata,
      ],
    ] as const) {
      const out = `${folder}/cdk.out`;
      const artifacts: Record<string, unknown> = {};
      for (const env of ["staging", "prod"]) {
        const stack = `${prefix}-${env}`;
        artifacts[`${stack}.assets`] = { type: "cdk:asset-manifest" };
        artifacts[stack] = {
          type: "aws:cloudformation:stack",
          properties: { templateFile: `${stack}.template.json`, tags: { environment: env } },
          additionalMetadataFile: `${stack}.metadata.json`,
        };
        write(`${out}/${stack}.template.json`, template(env));
        write(`${out}/${stack}.metadata.json`, metadata(env));
      }
      write(`${out}/manifest.json`, { version: "55.0.0", artifacts });
    }
  }
  return {
    repoRoot: root,
    graph: FIXTURE_GRAPH,
    importModule: async () => ({
      ITEM_ADDED: { source: "shop.cart-api", detailType: "ItemAdded" },
    }),
  };
}
