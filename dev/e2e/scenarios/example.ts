/** (e) `create-launchway --example` adds the orders example, and the repository passes `pnpm check`. */
import { existsSync } from "node:fs";
import path from "node:path";
import { assert, type Scenario } from "../lib.ts";
import { createFlags, npxCreate, prepareForCheck } from "./common.ts";

export const example: Scenario = {
  name: "example",
  description:
    "`create-launchway --example` makes a repository with orders that passes `pnpm check`",
  needs: ["create-launchway", "preset"],
  async run(ctx) {
    ctx.step("npx create-launchway e2e-example --yes --example …");
    await ctx.run("npx", npxCreate(ctx, "e2e-example", ["--yes", ...createFlags(), "--example"]));
    const repo = path.join(ctx.dir, "e2e-example");
    assert(
      existsSync(path.join(repo, "domains", "orders")),
      "--example did not add domains/orders.",
    );
    await prepareForCheck(ctx, repo);
    ctx.step("pnpm check in the new repository");
    await ctx.run("pnpm", ["check"], { cwd: repo });
  },
};
