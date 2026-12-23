/**
 * (f) `create-launchway --environments dev,staging,sandbox,prod --approval staging` creates a
 * repository whose environments.ts marks prod production with an approval, staging with an
 * approval and sandbox without, and that passes its own `pnpm check`.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { assert, type Scenario } from "../lib.ts";
import { npxCreate, prepareForCheck } from "./common.ts";

/** What each environment's entry in environments.ts says: [name, production, approvalBefore]. */
function marks(source: string): [string, boolean, boolean][] {
  const list = source.slice(source.indexOf("export const environments"));
  return list
    .split(/\n {2}\{\n/)
    .slice(1)
    .map((entry) => [
      /name: "([^"]+)"/.exec(entry)?.[1] ?? "?",
      entry.includes("\n    production: true,"),
      entry.includes("\n    approvalBefore: true,"),
    ]);
}

export const production: Scenario = {
  name: "production",
  description:
    "`create-launchway --environments dev,staging,sandbox,prod --approval staging` marks production and approvals, and `pnpm check` passes",
  needs: ["create-launchway", "preset"],
  async run(ctx) {
    ctx.step("npx create-launchway production-repo --environments dev,staging,sandbox,prod …");
    await ctx.run(
      "npx",
      npxCreate(ctx, "production-repo", [
        "--yes",
        "--environments",
        "dev,staging,sandbox,prod",
        "--approval",
        "staging",
        "--devops-account",
        "later",
        "--account",
        "dev=later",
        "--account",
        "staging=later",
        "--account",
        "sandbox=444444444444",
        "--account",
        "prod=555555555555",
        "--region",
        "us-east-1",
        "--github",
        "example-org/production-repo",
        "--codeowner",
        "@example-org/platform",
        "--alert-email",
        "alerts@example.net",
        "--skip-sign-in-check",
      ]),
    );
    const repo = path.join(ctx.dir, "production-repo");
    const source = readFileSync(path.join(repo, "platform", "config", "environments.ts"), "utf8");
    const found = JSON.stringify(marks(source));
    const expected = JSON.stringify([
      ["dev", false, false],
      ["staging", false, true],
      ["sandbox", false, false],
      ["prod", true, true],
    ]);
    assert(
      found === expected,
      `platform/config/environments.ts marks [name, production, approvalBefore] as ${found}, expected ${expected}.`,
    );
    const test = readFileSync(
      path.join(repo, "platform", "config", "environments.test.ts"),
      "utf8",
    );
    for (const row of [
      '["staging", false, true]',
      '["sandbox", false, false]',
      '["prod", true, true]',
    ]) {
      assert(test.includes(row), `platform/config/environments.test.ts does not pin ${row}.`);
    }

    await prepareForCheck(ctx, repo);
    ctx.step("pnpm check in the new repository");
    await ctx.run("pnpm", ["check"], { cwd: repo });
  },
};
