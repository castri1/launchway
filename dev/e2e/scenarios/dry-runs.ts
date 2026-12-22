/**
 * (g) `create-launchway … --dry-run` writes nothing, and without a terminal and with flags
 * missing it exits 2 and names the flags, instead of waiting for answers.
 */
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { assert, type Scenario } from "../lib.ts";
import { createFlags, npxCreate } from "./common.ts";

export const dryRuns: Scenario = {
  name: "dry-runs",
  description:
    "`create-launchway --dry-run` writes nothing; missing flags without a terminal exit 2",
  needs: ["create-launchway"],
  async run(ctx) {
    const before = readdirSync(ctx.dir).sort().join(",");

    ctx.step("create-launchway e2e-dry --yes … --dry-run");
    await ctx.run("npx", npxCreate(ctx, "e2e-dry", ["--yes", ...createFlags(), "--dry-run"]));
    assert(!existsSync(path.join(ctx.dir, "e2e-dry")), "--dry-run created e2e-dry/.");
    const after = readdirSync(ctx.dir).sort().join(",");
    assert(before === after, `--dry-run wrote into ${ctx.dir}: ${after}`);

    ctx.step("create-launchway e2e-missing (no flags, no terminal) exits 2 and lists the flags");
    // The scenario's commands have no terminal: stdin is closed.
    await ctx.runFailing(/--devops-account/, "npx", npxCreate(ctx, "e2e-missing", []), {
      exitCode: 2,
    });
    assert(
      !existsSync(path.join(ctx.dir, "e2e-missing")),
      "create-launchway created e2e-missing/ although flags were missing.",
    );
  },
};
