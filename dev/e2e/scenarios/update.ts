/**
 * (f) `pnpm launchway update` brings a new version into the repository `create` made.
 *
 * Publishes `….2` with a fixture migration added to @launchway/nx (it writes
 * .launchway/e2e-update.txt), then in that repository: `--dry-run` writes nothing; the update
 * moves the catalog to the new version, installs it, runs the migration and removes
 * migrations.json; `pnpm check` passes; and a second update changes nothing.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { assert, type Overlay, type Scenario } from "../lib.ts";
import { migrationsFile } from "../publish.ts";
import {
  assertCatalogAt,
  createdRepo,
  prepareForCheck,
  readJson,
  stageAll,
  unstagedChanges,
  writeJson,
} from "./common.ts";

const MARKER = ".launchway/e2e-update.txt";

/** Adds a migration at `version` to @launchway/nx's migrations file: it writes MARKER. */
export const fixtureMigration: Overlay = (sourceDir, version) => {
  const nxDir = path.join(sourceDir, "packages", "nx");
  const file = migrationsFile(nxDir);
  assert(file !== undefined && existsSync(file), "@launchway/nx has no migrations file.");
  // Under dist/, which the package publishes; plain JavaScript, so no build is needed.
  const implementation = path.join(nxDir, "dist", "e2e-fixture", "e2e-update.js");
  mkdirSync(path.dirname(implementation), { recursive: true });
  writeFileSync(
    implementation,
    [
      "// A migration that exists only in the e2e test's packages (dev/e2e/scenarios/update.ts).",
      "export default async function e2eUpdate(tree) {",
      `  tree.write(${JSON.stringify(MARKER)}, ${JSON.stringify(`Written by the e2e migration of ${version}.\n`)});`,
      "}",
      "",
    ].join("\n"),
  );
  const migrations = readJson<{ generators?: Record<string, unknown> }>(file);
  migrations.generators = {
    ...migrations.generators,
    "e2e-update": {
      version,
      description: "e2e fixture: writes .launchway/e2e-update.txt.",
      implementation: `./${path.relative(path.dirname(file), implementation).split(path.sep).join("/")}`,
    },
  };
  writeJson(file, migrations);
};

export const update: Scenario = {
  name: "update",
  description: "`pnpm launchway update` applies a new version's migration, and only once",
  needs: ["update", "create-launchway", "preset"],
  after: ["create"],
  async run(ctx) {
    const repo = createdRepo(ctx);
    ctx.step("publishing a second version with a fixture migration");
    const next = await ctx.publish(2, fixtureMigration);
    await stageAll(ctx, repo);

    ctx.step(`pnpm launchway update --to ${next} --dry-run writes nothing`);
    await ctx.run("pnpm", ["launchway", "update", "--to", next, "--dry-run"], { cwd: repo });
    const dryRun = await unstagedChanges(ctx, repo);
    assert(dryRun.length === 0, `--dry-run changed files:\n${dryRun.join("\n")}`);

    ctx.step(`pnpm launchway update --to ${next} --yes`);
    await ctx.run("pnpm", ["launchway", "update", "--to", next, "--yes"], { cwd: repo });
    assertCatalogAt(repo, next);
    const installed = readJson<{ version: string }>(
      path.join(repo, "node_modules", "@launchway", "nx", "package.json"),
    ).version;
    assert(installed === next, `@launchway/nx is installed at ${installed}, not ${next}.`);
    assert(existsSync(path.join(repo, MARKER)), `the fixture migration did not write ${MARKER}.`);
    assert(
      readFileSync(path.join(repo, MARKER), "utf8").includes(next),
      `${MARKER} was not written by the migration of ${next}.`,
    );
    assert(
      !existsSync(path.join(repo, "migrations.json")),
      "migrations.json is still there after the update.",
    );

    await prepareForCheck(ctx, repo);
    ctx.step("pnpm check after the update");
    await ctx.run("pnpm", ["check"], { cwd: repo });

    // launchway update needs a clean working tree (its changes are reviewed on their own), so
    // the first update is committed, as its pull request would be.
    ctx.step("a second update changes nothing");
    await stageAll(ctx, repo);
    await ctx.run("git", ["commit", "--quiet", "-m", `Update Launchway to ${next}`], {
      cwd: repo,
    });
    const output = await ctx.run("pnpm", ["launchway", "update", "--to", next, "--yes"], {
      cwd: repo,
    });
    assert(
      output.includes("already up to date"),
      `the second update did not report that the repository is up to date:\n${output}`,
    );
    const again = await ctx.run("git", ["status", "--porcelain", "--untracked-files=all"], {
      cwd: repo,
    });
    assert(again.trim() === "", `the second update changed files:\n${again}`);
  },
};
