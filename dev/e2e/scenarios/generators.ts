/**
 * (b) A minimal Nx workspace installs nx and @launchway/nx from the registry, and
 * `launchway new domain demo --dry-run` shows the domain's files and writes none.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { assert, type Scenario } from "../lib.ts";
import { catalogVersion, workspaceYaml, writeJson } from "./common.ts";

export const generators: Scenario = {
  name: "generators",
  description: "`launchway new domain --dry-run` runs from the installed @launchway/nx",
  needs: [],
  async run(ctx) {
    const workspace = path.join(ctx.dir, "workspace");
    mkdirSync(workspace);
    writeJson(path.join(workspace, "package.json"), {
      name: "e2e-generators",
      private: true,
      type: "module",
      packageManager: ctx.packageManager,
      devDependencies: {
        "@launchway/nx": ctx.version,
        "@nx/devkit": catalogVersion(ctx, "@nx/devkit"),
        nx: catalogVersion(ctx, "nx"),
        typescript: catalogVersion(ctx, "typescript"),
      },
    });
    writeFileSync(path.join(workspace, "pnpm-workspace.yaml"), workspaceYaml());
    writeJson(path.join(workspace, "nx.json"), {});
    writeJson(path.join(workspace, "tsconfig.json"), { files: [], references: [] });
    writeFileSync(path.join(workspace, "pyproject.toml"), "[tool.uv.workspace]\nmembers = [\n]\n");

    ctx.step("installing nx and @launchway/nx");
    await ctx.run("pnpm", ["install", "--reporter=append-only"], { cwd: workspace });

    ctx.step("launchway new domain demo --dry-run");
    const output = await ctx.run(
      "pnpm",
      [
        "exec",
        "launchway",
        "new",
        "domain",
        "demo",
        "--owners",
        "@example-org/platform",
        "--dry-run",
      ],
      { cwd: workspace },
    );
    assert(
      output.includes("domains/demo/infra/package.json"),
      "the dry run did not list domains/demo/infra/package.json.",
    );
    assert(!existsSync(path.join(workspace, "domains")), "--dry-run wrote domains/.");
  },
};
