import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assemblyFolder,
  CHECKS_METADATA_KEY,
  checkValidationReports,
  findUncheckedTemplates,
  REQUIRED_CHECKS,
} from "./checked.ts";
import { checkTemplates } from "./iam-users.ts";

const FIX =
  "Fix: build the app with launchwayApp() from @launchway/cdk-patterns (an app that is not a project calls addChecks(app) from the same package), then synthesize again with `pnpm synth <project>`.";
const CLEAN_REPORT = { version: "55.0.0", title: "Validation Report", pluginReports: [] };

/** A template as launchwayApp() writes it: marked with the checks that ran. */
const checked = (resources: Record<string, unknown> = {}) => ({
  Metadata: { [CHECKS_METADATA_KEY]: [...REQUIRED_CHECKS] },
  Resources: resources,
});
/** A template as `new App()` writes it: no mark. */
const unchecked = () => ({
  Resources: { Queue: { Type: "AWS::SQS::Queue" } },
  Parameters: { BootstrapVersion: { Type: "AWS::SSM::Parameter::Value<String>" } },
});

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function workspace(files: Record<string, unknown>): string {
  const root = mkdtempSync(path.join(tmpdir(), "repo-checks-checked-"));
  dirs.push(root);
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, typeof content === "string" ? content : JSON.stringify(content));
  }
  return root;
}

describe("assemblyFolder", () => {
  it("is the path up to the first cdk.out folder, for nested assemblies too", () => {
    expect(assemblyFolder("a/infra/cdk.out/Stack.template.json")).toBe("a/infra/cdk.out");
    expect(assemblyFolder("a/cdk.out/assembly-Prod/Stack.template.json")).toBe("a/cdk.out");
    expect(assemblyFolder("cdk.out/Stack.template.json")).toBe("cdk.out");
  });
});

describe("findUncheckedTemplates", () => {
  it("accepts a template marked with every check", () => {
    expect(findUncheckedTemplates([{ file: "a.template.json", template: checked() }])).toEqual([]);
  });

  it("reports a template without the mark, and says how to fix it", () => {
    expect(
      findUncheckedTemplates([{ file: "infra/cdk.out/S.template.json", template: unchecked() }]),
    ).toEqual([
      `infra/cdk.out/S.template.json: was synthesized without AwsSolutions, Launchway, LaunchwaySuppressions (its Metadata has no "Launchway::Checks" listing them), so cdk-nag and the Launchway checks did not run on it. ${FIX}`,
    ]);
  });

  it.each([
    [
      { Metadata: { [CHECKS_METADATA_KEY]: ["Launchway", "LaunchwaySuppressions"] } },
      "AwsSolutions",
    ],
    [{ Metadata: { [CHECKS_METADATA_KEY]: "AwsSolutions" } }, "AwsSolutions, Launchway"],
    [{ Metadata: null }, "AwsSolutions, Launchway"],
    [null, "AwsSolutions, Launchway"],
  ])("names the checks missing from %j", (template, missing) => {
    const [problem] = findUncheckedTemplates([{ file: "t.template.json", template }]);
    expect(problem).toContain(`t.template.json: was synthesized without ${missing}`);
  });
});

describe("checkValidationReports", () => {
  it("accepts a cdk.out folder whose report records no failure", async () => {
    const root = workspace({
      "a/cdk.out/validation-report.json": {
        ...CLEAN_REPORT,
        pluginReports: [{ pluginName: "AwsSolutions", conclusion: "success", violations: [] }],
      },
    });
    expect(await checkValidationReports(root, ["a/cdk.out/S.template.json"])).toEqual([]);
  });

  it("reports a cdk.out folder without a validation report, once for all its templates", async () => {
    const root = workspace({});
    expect(
      await checkValidationReports(root, [
        "a/cdk.out/S1.template.json",
        "a/cdk.out/assembly-Prod/S2.template.json",
      ]),
    ).toEqual([
      `a/cdk.out: has templates but no validation-report.json, so CDK's validation, which runs cdk-nag, did not run. ${FIX}`,
    ]);
  });

  it("reports a report that records a failed check, or is not JSON", async () => {
    const root = workspace({
      "a/cdk.out/validation-report.json": {
        ...CLEAN_REPORT,
        pluginReports: [
          { pluginName: "AwsSolutions", conclusion: "failure", violations: [{}, {}] },
          { pluginName: "Launchway", conclusion: "success", violations: [{}] },
        ],
      },
      "b/cdk.out/validation-report.json": "{",
    });
    const problems = await checkValidationReports(root, [
      "a/cdk.out/S.template.json",
      "b/cdk.out/S.template.json",
    ]);
    expect(problems).toHaveLength(2);
    expect(problems[0]).toBe(
      "a/cdk.out/validation-report.json: the synthesis that wrote these templates failed its checks: AwsSolutions (2 finding(s)). Fix the findings it lists (accept one only with suppress() from @launchway/cdk-patterns), then synthesize again with `pnpm synth <project>`.",
    );
    expect(problems[1]).toMatch(/^b\/cdk\.out\/validation-report\.json: is not valid JSON/);
  });
});

describe("checkTemplates on an app that skipped cdk-nag", () => {
  it("fails for a project whose main.ts uses new App() instead of launchwayApp()", async () => {
    // What `new App()` writes: templates without the mark, and an empty report from CDK's
    // built-in CloudFormation validation, the same as a clean run with cdk-nag.
    const root = workspace({
      "domains/orders/projects/orders-api/infra/cdk.out/orders-orders-api-staging.template.json":
        checked(),
      "domains/orders/projects/orders-api/infra/cdk.out/validation-report.json": CLEAN_REPORT,
      "domains/orders/projects/plain/infra/cdk.out/Plain.template.json": unchecked(),
      "domains/orders/projects/plain/infra/cdk.out/validation-report.json": CLEAN_REPORT,
    });
    const report = await checkTemplates(root);
    expect(report.templates).toHaveLength(2);
    expect(report.problems).toEqual([
      `domains/orders/projects/plain/infra/cdk.out/Plain.template.json: was synthesized without AwsSolutions, Launchway, LaunchwaySuppressions (its Metadata has no "Launchway::Checks" listing them), so cdk-nag and the Launchway checks did not run on it. ${FIX}`,
    ]);
  });
});
