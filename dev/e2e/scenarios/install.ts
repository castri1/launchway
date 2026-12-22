/**
 * (a) A new project installs every published package from the registry, with the supply-chain
 * rules of a generated repository, gets exactly this run's version of each, and every bin
 * answers --help. Without the exclusion of Launchway's packages, the 3-day rule must refuse
 * the brand-new version.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { assert, type Scenario } from "../lib.ts";
import { catalogVersion, readJson, workspaceYaml, writeJson } from "./common.ts";

/** Peers of the packages (aws-cdk-lib, constructs, Nx), at this repository's versions. */
const PEERS = ["aws-cdk-lib", "constructs", "nx", "@nx/devkit"];

export const install: Scenario = {
  name: "install",
  description: "every published package installs from the registry and every bin answers --help",
  needs: [],
  async run(ctx) {
    const project = path.join(ctx.dir, "project");
    mkdirSync(project);
    const dependencies: Record<string, string> = {};
    for (const pkg of ctx.packages) dependencies[pkg.name] = ctx.version;
    for (const peer of PEERS) dependencies[peer] = catalogVersion(ctx, peer);
    writeJson(path.join(project, "package.json"), {
      name: "e2e-install",
      private: true,
      type: "module",
      packageManager: ctx.packageManager,
      dependencies,
    });
    writeJson(path.join(project, "nx.json"), {});
    writeFileSync(path.join(project, "pnpm-workspace.yaml"), workspaceYaml());

    ctx.step(`installing ${ctx.packages.length} packages at ${ctx.version}`);
    await ctx.run("pnpm", ["install", "--reporter=append-only"], { cwd: project });

    for (const pkg of ctx.packages) {
      const installed = readJson<{ version: string }>(
        path.join(project, "node_modules", pkg.name, "package.json"),
      ).version;
      assert(
        installed === ctx.version,
        `${pkg.name} installed at ${installed} instead of ${ctx.version}.`,
      );
    }

    const bins = ctx.packages.flatMap((pkg) => pkg.bins);
    ctx.step(`running ${bins.length} bins with --help (${bins.join(", ")})`);
    for (const bin of bins) {
      const output = await ctx.run(path.join(project, "node_modules", ".bin", bin), ["--help"], {
        cwd: project,
      });
      assert(/usage/i.test(output), `\`${bin} --help\` printed no usage:\n${output}`);
    }

    ctx.step("without the exclusion, minimumReleaseAge refuses the new version");
    const strict = path.join(ctx.dir, "strict");
    mkdirSync(strict);
    const first = ctx.packages[0];
    assert(first !== undefined, "no package was published.");
    writeJson(path.join(strict, "package.json"), {
      name: "e2e-install-strict",
      private: true,
      packageManager: ctx.packageManager,
      dependencies: { [first.name]: ctx.version },
    });
    writeFileSync(
      path.join(strict, "pnpm-workspace.yaml"),
      "minimumReleaseAge: 4320\nminimumReleaseAgeStrict: true\n",
    );
    await ctx.runFailing("minimumReleaseAge", "pnpm", ["install", "--reporter=append-only"], {
      cwd: strict,
    });
  },
};
