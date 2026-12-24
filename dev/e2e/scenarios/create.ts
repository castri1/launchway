/**
 * (c) `npx create-launchway e2e-repo --yes …` with every flag (two environments, fake account
 * IDs, example.net emails, no sign-in check) creates a repository that passes `pnpm check`.
 * Later scenarios (`all-generators`, `update`) start from it.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { assert, type Scenario } from "../lib.ts";
import {
  ACCOUNTS,
  assertCatalogAt,
  createFlags,
  npxCreate,
  prepareForCheck,
  stageAll,
} from "./common.ts";
import { assertShortEnding } from "./github-setup.ts";

export const create: Scenario = {
  name: "create",
  description: "`npx create-launchway` makes a repository that passes `pnpm check`",
  needs: ["create-launchway", "preset"],
  async run(ctx) {
    ctx.step("npx create-launchway e2e-repo --yes …");
    const output = await ctx.run("npx", npxCreate(ctx, "e2e-repo", ["--yes", ...createFlags()]));
    assertShortEnding(output);
    const repo = path.join(ctx.dir, "e2e-repo");
    assert(existsSync(path.join(repo, "pnpm-workspace.yaml")), `${repo} is not a repository.`);

    assertCatalogAt(repo, ctx.version);
    assert(
      !existsSync(path.join(repo, "domains", "orders")),
      "the repository has the orders example without --example.",
    );
    const environments = readFileSync(
      path.join(repo, "platform", "config", "environments.ts"),
      "utf8",
    );
    for (const value of [...Object.values(ACCOUNTS), "alerts@example.net", "us-east-1"]) {
      assert(
        environments.includes(value),
        `platform/config/environments.ts does not contain ${value}.`,
      );
    }

    await prepareForCheck(ctx, repo);
    ctx.step("pnpm check in the new repository");
    await ctx.run("pnpm", ["check"], { cwd: repo });

    // Later scenarios compare against this state.
    await stageAll(ctx, repo);
    ctx.shared.set("create.repo", repo);
  },
};
