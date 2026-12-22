import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findDuplicateApiMappings } from "./api-mappings.ts";
import { checkTemplates } from "./iam-users.ts";

const DOMAIN_PARAMETER = "/platform/api/domain-name";

/** A template like ProjectApi's: an API mapping on the SSM-read domain, for one stage. */
function apiTemplate(stage: string, key: string, logicalId = "ApiMapping1A2B3C4D"): unknown {
  return {
    Metadata: { "Launchway::Checks": ["AwsSolutions", "Launchway", "LaunchwaySuppressions"] },
    Parameters: {
      SsmParameterValueplatformapidomainname: {
        Type: "AWS::SSM::Parameter::Value<String>",
        Default: DOMAIN_PARAMETER,
      },
    },
    Resources: {
      [logicalId]: {
        Type: "AWS::ApiGatewayV2::ApiMapping",
        Properties: {
          ApiId: { Ref: "ApiF70053CD" },
          ApiMappingKey: key,
          DomainName: { Ref: "SsmParameterValueplatformapidomainname" },
          Stage: stage,
        },
      },
    },
  };
}

describe("findDuplicateApiMappings", () => {
  it("reports a base path that two projects map in the same environment, and says how to fix it", () => {
    const problems = findDuplicateApiMappings([
      {
        file: "orders-api/cdk.out/orders-orders-api-prod.template.json",
        template: apiTemplate("prod", "orders"),
      },
      {
        file: "returns-api/cdk.out/orders-returns-api-prod.template.json",
        template: apiTemplate("prod", "orders"),
      },
    ]);
    expect(problems).toEqual([
      `API base path "orders" is mapped 2 times on the API domain (SSM parameter ${DOMAIN_PARAMETER}) in environment "prod": orders-api/cdk.out/orders-orders-api-prod.template.json (ApiMapping1A2B3C4D), returns-api/cdk.out/orders-returns-api-prod.template.json (ApiMapping1A2B3C4D). Only one API can own a base path. Fix: give each ProjectApi its own basePath ("<domain>" or "<domain>/<sub-path>", such as "orders/invoices"), then synthesize again with \`pnpm synth <project>\`.`,
    ]);
  });

  it("compares per environment: the same path in staging and prod is fine", () => {
    expect(
      findDuplicateApiMappings([
        {
          file: "a/cdk.out/orders-orders-api-staging.template.json",
          template: apiTemplate("staging", "orders"),
        },
        {
          file: "a/cdk.out/orders-orders-api-prod.template.json",
          template: apiTemplate("prod", "orders"),
        },
      ]),
    ).toEqual([]);
  });

  it("allows different paths, including sub-paths, on the same domain", () => {
    expect(
      findDuplicateApiMappings([
        { file: "a.template.json", template: apiTemplate("prod", "orders") },
        { file: "b.template.json", template: apiTemplate("prod", "orders/invoices") },
      ]),
    ).toEqual([]);
  });

  it("treats leading and trailing slashes as the same path, and finds duplicates in one template", () => {
    const template = apiTemplate("prod", "/orders/") as { Resources: Record<string, unknown> };
    template.Resources.SecondMapping = {
      Type: "AWS::ApiGatewayV2::ApiMapping",
      Properties: {
        ApiMappingKey: "orders",
        DomainName: { Ref: "SsmParameterValueplatformapidomainname" },
        Stage: "prod",
      },
    };
    expect(findDuplicateApiMappings([{ file: "a.template.json", template }])).toHaveLength(1);
  });

  it("does not compare mappings on different domains", () => {
    const literal = (domain: string) => ({
      Resources: {
        M: {
          Type: "AWS::ApiGatewayV2::ApiMapping",
          Properties: { ApiMappingKey: "orders", DomainName: domain, Stage: "prod" },
        },
      },
    });
    expect(
      findDuplicateApiMappings([
        { file: "a.template.json", template: literal("api.example.com") },
        { file: "b.template.json", template: literal("partners.example.com") },
      ]),
    ).toEqual([]);
  });

  it.each([null, {}, { Resources: null }, { Resources: { A: null, B: { Type: 3 } } }])(
    "ignores a template without usable resources: %j",
    (template) => {
      expect(findDuplicateApiMappings([{ file: "t.template.json", template }])).toEqual([]);
    },
  );
});

describe("checkTemplates with API mappings", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("fails when two projects' cdk.out folders map the same base path in one environment", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "repo-checks-mappings-"));
    dirs.push(root);
    const files = {
      "domains/orders/projects/orders-api/infra/cdk.out/orders-orders-api-prod.template.json":
        apiTemplate("prod", "orders"),
      "domains/orders/projects/returns-api/infra/cdk.out/orders-returns-api-prod.template.json":
        apiTemplate("prod", "orders"),
      "domains/orders/projects/returns-api/infra/cdk.out/orders-returns-api-staging.template.json":
        apiTemplate("staging", "orders/returns"),
    };
    for (const [file, template] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), JSON.stringify(template));
      writeFileSync(
        path.join(root, path.dirname(file), "validation-report.json"),
        JSON.stringify({ pluginReports: [] }),
      );
    }
    const report = await checkTemplates(root);
    expect(report.templates).toHaveLength(3);
    expect(report.problems).toHaveLength(1);
    expect(report.problems[0]).toMatch(
      /^API base path "orders" is mapped 2 times .* in environment "prod"/,
    );
  });
});
