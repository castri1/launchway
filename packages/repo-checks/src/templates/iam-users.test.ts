import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkTemplates, findIamUsers } from "./iam-users.ts";

const FIXTURES = path.resolve(import.meta.dirname, "../../fixtures/templates");
/** CDK's validation report after a clean synthesis. */
const CLEAN_REPORT = JSON.stringify({
  version: "55.0.0",
  title: "Validation Report",
  pluginReports: [],
});
const REASON =
  'People sign in through IAM Identity Center and workloads use roles; see design.md section 5 "Security controls".';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function workspace(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), "repo-checks-templates-"));
  dirs.push(root);
  for (const [file, fixtureOrContent] of Object.entries(files)) {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    if (fixtureOrContent.endsWith(".template.json")) {
      copyFileSync(path.join(FIXTURES, fixtureOrContent), target);
    } else {
      writeFileSync(target, fixtureOrContent);
    }
  }
  return root;
}

describe("findIamUsers", () => {
  it("reports every IAM user, access key, group membership and user policy", () => {
    const template = JSON.parse(
      readFileSync(path.join(FIXTURES, "with-iam-user.template.json"), "utf8"),
    );
    expect(findIamUsers("cdk.out/Stack.template.json", template)).toEqual([
      `cdk.out/Stack.template.json: DeployUser is AWS::IAM::User. ${REASON}`,
      `cdk.out/Stack.template.json: DeployUserKey is AWS::IAM::AccessKey. ${REASON}`,
      `cdk.out/Stack.template.json: DeployUserInGroup is AWS::IAM::UserToGroupAddition. ${REASON}`,
      `cdk.out/Stack.template.json: DeployUserPolicy is AWS::IAM::UserPolicy. ${REASON}`,
    ]);
  });

  it("allows roles, groups and managed policies", () => {
    const template = JSON.parse(
      readFileSync(path.join(FIXTURES, "with-roles-only.template.json"), "utf8"),
    );
    expect(findIamUsers("t.template.json", template)).toEqual([]);
  });

  it.each([null, {}, { Resources: null }, { Resources: { A: null, B: { Type: 3 } } }])(
    "ignores a template without usable resources: %j",
    (template) => {
      expect(findIamUsers("t.template.json", template)).toEqual([]);
    },
  );
});

describe("checkTemplates", () => {
  it("passes when there are no templates", async () => {
    const root = workspace({ "README.md": "no templates" });
    expect(await checkTemplates(root)).toEqual({ templates: [], problems: [] });
  });

  it("scans templates in any cdk.out folder, including nested assemblies", async () => {
    const root = workspace({
      "domains/orders/projects/orders-api/infra/cdk.out/OrdersApiStaging.template.json":
        "with-roles-only.template.json",
      "domains/orders/projects/orders-api/infra/cdk.out/validation-report.json": CLEAN_REPORT,
      "platform/accounts/cdk.out/assembly-Prod/Baseline.template.json":
        "with-iam-user.template.json",
      "platform/accounts/cdk.out/validation-report.json": CLEAN_REPORT,
    });
    const report = await checkTemplates(root);
    expect(report.templates).toEqual([
      "domains/orders/projects/orders-api/infra/cdk.out/OrdersApiStaging.template.json",
      "platform/accounts/cdk.out/assembly-Prod/Baseline.template.json",
    ]);
    expect(report.problems).toHaveLength(4);
    expect(report.problems[0]).toBe(
      `platform/accounts/cdk.out/assembly-Prod/Baseline.template.json: DeployUser is AWS::IAM::User. ${REASON}`,
    );
  });

  it("ignores templates outside cdk.out and under node_modules", async () => {
    const root = workspace({
      "fixtures/Stack.template.json": "with-iam-user.template.json",
      "node_modules/some-package/cdk.out/Stack.template.json": "with-iam-user.template.json",
      "infra/cdk.out/manifest.json": '{"Resources":{"U":{"Type":"AWS::IAM::User"}}}',
    });
    expect(await checkTemplates(root)).toEqual({ templates: [], problems: [] });
  });

  it("fails on a template that is not valid JSON", async () => {
    const root = workspace({
      "infra/cdk.out/Broken.template.json": "{",
      "infra/cdk.out/validation-report.json": CLEAN_REPORT,
    });
    const report = await checkTemplates(root);
    expect(report.problems).toHaveLength(1);
    expect(report.problems[0]).toMatch(
      /^infra\/cdk\.out\/Broken\.template\.json: is not valid JSON/,
    );
  });
});
