import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { Code } from "aws-cdk-lib/aws-lambda";
import { afterAll, describe, expect, it } from "vitest";
import { launchwayApp, launchwayDomainApp, type ProjectStack } from "./app.ts";
import { NODE_RUNTIME } from "./code.ts";
import {
  DomainFlags,
  FLAGS_APPLICATION_VARIABLE,
  FLAGS_ENVIRONMENT_VARIABLE,
  FLAGS_PROFILE_VARIABLE,
  featureFlagsDocument,
  parseFlags,
} from "./flags.ts";
import { ProjectFunction } from "./function.ts";
import { testEnvironments, testStack } from "./test-helpers.ts";

const dir = mkdtempSync(join(tmpdir(), "launchway-flags-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let files = 0;
/** Writes a flags.json and returns its path. */
function flagsFile(content: unknown): string {
  files += 1;
  const file = join(dir, `flags-${files}.json`);
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
  return file;
}

const ENVIRONMENTS = ["staging", "prod"];

const example = {
  flags: {
    "order-item-count": {
      description: "GET /orders/{orderId} returns itemCount",
      environments: { staging: true, prod: false },
    },
    "new-checkout": { description: "The new checkout", environments: { staging: true } },
  },
};

/** The domain infra app of `orders`, one template per environment. */
function domainTemplates(file: string): Map<string, Template> {
  const { stacks } = launchwayDomainApp({
    domain: "orders",
    config: { environments: testEnvironments },
    app: new App(),
    build: (stack) => {
      new DomainFlags(stack, "Flags", { file });
    },
  });
  return new Map(stacks.map((stack) => [stack.config.name, Template.fromStack(stack)]));
}

describe("flags.json", () => {
  it("accepts kebab-case flags with a description and boolean values per environment", () => {
    expect(parseFlags(example, ENVIRONMENTS)).toEqual(example);
    expect(parseFlags({ flags: {} }, ENVIRONMENTS)).toEqual({ flags: {} });
  });

  it("rejects names that are not kebab-case or longer than 64 characters", () => {
    for (const name of [
      "OrderItemCount",
      "order_item_count",
      "order--count",
      "-order",
      "a".repeat(65),
    ]) {
      expect(() =>
        parseFlags({ flags: { [name]: { description: "x", environments: {} } } }, ENVIRONMENTS),
      ).toThrow(/not kebab-case/);
    }
    expect(() =>
      parseFlags(
        { flags: { ["a".repeat(64)]: { description: "x", environments: {} } } },
        ENVIRONMENTS,
      ),
    ).not.toThrow();
  });

  it("rejects an environment that is not in platform/config, naming it and the valid ones", () => {
    expect(() =>
      parseFlags(
        { flags: { "new-checkout": { description: "x", environments: { qa: true } } } },
        ENVIRONMENTS,
        "domains/orders/infra/flags.json",
      ),
    ).toThrow(
      /domains\/orders\/infra\/flags.json is invalid:\n- flags.new-checkout.environments has "qa", which is not an environment in platform\/config\/environments.ts \(staging, prod\)/,
    );
  });

  it("rejects missing descriptions, values that are not booleans and unknown properties", () => {
    const check = (value: unknown) => () => parseFlags(value, ENVIRONMENTS);
    expect(check({ flags: { a: { environments: {} } } })).toThrow(
      /must have required property 'description'/,
    );
    expect(check({ flags: { a: { description: "", environments: {} } } })).toThrow(/description/);
    expect(check({ flags: { a: { description: "x", environments: { staging: "yes" } } } })).toThrow(
      /flags.json.flags.a.environments.staging must be boolean/,
    );
    expect(check({ flags: { a: { description: "x", environments: {}, owner: "me" } } })).toThrow(
      /unknown property "owner"/,
    );
    expect(check({})).toThrow(/must have required property 'flags'/);
  });

  it("becomes one AppConfig feature-flags document per environment; a missing environment is off", () => {
    const file = parseFlags(example, ENVIRONMENTS);
    expect(featureFlagsDocument(file, "staging")).toEqual({
      version: "1",
      flags: {
        "new-checkout": { name: "new-checkout", description: "The new checkout" },
        "order-item-count": {
          name: "order-item-count",
          description: "GET /orders/{orderId} returns itemCount",
        },
      },
      values: { "new-checkout": { enabled: true }, "order-item-count": { enabled: true } },
    });
    expect(featureFlagsDocument(file, "prod").values).toEqual({
      "new-checkout": { enabled: false },
      "order-item-count": { enabled: false },
    });
    // Sorted keys: the same flags in another order give the same content.
    expect(Object.keys(featureFlagsDocument(file, "prod").flags)).toEqual([
      "new-checkout",
      "order-item-count",
    ]);
  });
});

describe("DomainFlags", () => {
  const templates = domainTemplates(flagsFile(example));
  const staging = templates.get("staging") as Template;
  const prod = templates.get("prod") as Template;

  it("lives in the domain's own stacks, named <domain>-infra-<environment>", () => {
    const { stacks } = launchwayDomainApp({
      domain: "orders",
      config: { environments: testEnvironments },
      app: new App(),
      build: () => {},
    });
    expect(stacks.map((s) => s.stackName)).toEqual(["orders-infra-staging", "orders-infra-prod"]);
    expect(stacks.every((s) => s.domainInfra && s.project === "infra")).toBe(true);
  });

  it("creates the domain's application, the environment and a feature-flags profile", () => {
    staging.hasResourceProperties("AWS::AppConfig::Application", { Name: "orders" });
    staging.hasResourceProperties("AWS::AppConfig::Environment", { Name: "staging" });
    prod.hasResourceProperties("AWS::AppConfig::Environment", { Name: "prod" });
    staging.hasResourceProperties("AWS::AppConfig::ConfigurationProfile", {
      Name: "feature-flags",
      LocationUri: "hosted",
      Type: "AWS.AppConfig.FeatureFlags",
    });
  });

  it("hosts each environment's values and deploys them all at once, without bake time", () => {
    const content = (template: Template) => {
      const versions = Object.values(
        template.findResources("AWS::AppConfig::HostedConfigurationVersion"),
      ) as { Properties: { Content: string; ContentType: string } }[];
      expect(versions).toHaveLength(1);
      expect(versions[0]?.Properties.ContentType).toBe("application/json");
      return JSON.parse(versions[0]?.Properties.Content as string);
    };
    expect(content(staging).values["order-item-count"]).toEqual({ enabled: true });
    expect(content(prod).values["order-item-count"]).toEqual({ enabled: false });

    staging.hasResourceProperties("AWS::AppConfig::DeploymentStrategy", {
      Name: "orders-flags-all-at-once",
      GrowthFactor: 100,
      GrowthType: "LINEAR",
      DeploymentDurationInMinutes: 0,
      FinalBakeTimeInMinutes: 0,
      ReplicateTo: "NONE",
    });
    staging.resourceCountIs("AWS::AppConfig::Deployment", 1);
    staging.hasResourceProperties("AWS::AppConfig::Deployment", {
      DeploymentStrategyId: { Ref: Match.anyValue() },
      ConfigurationVersion: { Ref: Match.anyValue() },
    });
  });

  it("publishes the three IDs in SSM for the domain's projects", () => {
    for (const name of ["application-id", "environment-id", "profile-id"]) {
      staging.hasResourceProperties("AWS::SSM::Parameter", {
        Name: `/domains/orders/flags/${name}`,
        Type: "String",
      });
    }
  });

  it("fails synthesis on an invalid flags.json, and in a project's stack", () => {
    expect(() =>
      domainTemplates(
        flagsFile({ flags: { "new-checkout": { description: "x", environments: { dev: true } } } }),
      ),
    ).toThrow(/"dev", which is not an environment/);
    expect(() => domainTemplates(flagsFile("{ not json"))).toThrow(/is not valid JSON/);
    const file = flagsFile(example);
    expect(() => testStack((stack) => new DomainFlags(stack, "Flags", { file }))).toThrow(
      /created by its own infrastructure \(domains\/orders\/infra/,
    );
  });

  it("reserves the project name infra for the domain's own infrastructure", () => {
    expect(() =>
      launchwayApp({
        config: { environments: testEnvironments },
        domain: "orders",
        project: "infra",
        app: new App(),
        build: () => {},
      }),
    ).toThrow(/reserved for the domain's own infrastructure/);
  });
});

describe("DomainFlags.fromDomain().grantRead()", () => {
  function reader(build: (stack: ProjectStack, fn: ProjectFunction) => void) {
    return Template.fromStack(
      testStack((stack) => {
        const fn = new ProjectFunction(stack, "Handler", {
          code: {
            code: Code.fromInline("exports.handler = async () => {}"),
            runtime: NODE_RUNTIME,
            handler: "index.handler",
          },
          alarms: false,
        });
        build(stack, fn);
      }),
    );
  }

  it("allows only the two read actions on the exact configuration, with IDs read from SSM", () => {
    const template = reader((stack, fn) => DomainFlags.fromDomain(stack, "orders").grantRead(fn));
    const policies = Object.values(template.findResources("AWS::IAM::Policy")) as {
      Properties: { PolicyDocument: { Statement: { Action: unknown; Resource: unknown }[] } };
    }[];
    const statements = policies.flatMap((p) => p.Properties.PolicyDocument.Statement);
    const appconfig = statements.filter((s) => JSON.stringify(s.Action).includes("appconfig:"));
    expect(appconfig).toHaveLength(1);
    expect(appconfig[0]?.Action).toEqual([
      "appconfig:StartConfigurationSession",
      "appconfig:GetLatestConfiguration",
    ]);
    const resource = JSON.stringify(appconfig[0]?.Resource);
    expect(resource).toMatch(
      /:appconfig:us-east-1:222222222222:application\/".*"\/environment\/".*"\/configuration\/"/,
    );
    expect(resource).not.toContain("*");

    const parameters = template.toJSON().Parameters as Record<string, { Default?: string }>;
    const names = Object.values(parameters).map((p) => p.Default);
    expect(names).toEqual(
      expect.arrayContaining([
        "/domains/orders/flags/application-id",
        "/domains/orders/flags/environment-id",
        "/domains/orders/flags/profile-id",
      ]),
    );
    template.hasResourceProperties("AWS::Lambda::Function", {
      Environment: {
        Variables: {
          [FLAGS_APPLICATION_VARIABLE]: {
            Ref: Match.stringLikeRegexp("domainsordersflagsapplicationid"),
          },
          [FLAGS_ENVIRONMENT_VARIABLE]: {
            Ref: Match.stringLikeRegexp("domainsordersflagsenvironmentid"),
          },
          [FLAGS_PROFILE_VARIABLE]: { Ref: Match.stringLikeRegexp("domainsordersflagsprofileid") },
        },
      },
    });
  });

  it("refuses another domain's flags", () => {
    expect(() =>
      reader((stack, fn) => DomainFlags.fromDomain(stack, "billing").grantRead(fn)),
    ).toThrow(/orders\/orders-api can't read the flags of domain "billing"/);
  });
});

describe("ProjectStack.environmentNames", () => {
  it("lists every environment even when synthesis is limited to one", () => {
    const stack = testStack(() => {}, "prod");
    expect(stack.environmentNames).toEqual(["staging", "prod"]);
  });
});
