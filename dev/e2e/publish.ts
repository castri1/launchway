/**
 * Publishes Launchway's packages to the local registry, from a temporary `git worktree` of HEAD
 * so the real working tree is never touched (uncommitted changes are not published).
 *
 * prepareSource() checks out HEAD, installs, builds every package and finds which features the
 * commit has; publish() sets every package to one version (`nx release version`, the lockstep
 * group in nx.json), applies an overlay if given, packs each package with `pnpm pack` and
 * publishes the tarballs with dev/release/publish.ts, as the publish workflow does (decision
 * 0009): `pnpm publish <tarball>`, dependencies first. Only pnpm packs: it applies publishConfig
 * and turns `catalog:` and `workspace:*` into versions.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { publishTarballs } from "../release/publish.ts";
import {
  assertLocalRegistry,
  cleanEnv,
  describeCommand,
  Failure,
  type Feature,
  logOnly,
  type Overlay,
  onCleanup,
  type PublishedPackage,
  ROOT,
  runCommand,
  tail,
} from "./lib.ts";

export interface Source {
  /** The worktree. */
  readonly dir: string;
  /** The commit published. */
  readonly commit: string;
  readonly packages: readonly PublishedPackage[];
  /** Each feature the commit lacks, with the reason; a feature not in the map is present. */
  readonly missing: ReadonlyMap<Feature, string>;
  publish(registry: PublishTarget, version: string, overlay?: Overlay): Promise<void>;
  /** Removes the worktree. Safe to call more than once. */
  dispose(): Promise<void>;
}

/** Where to publish: the local registry and the environment holding its token. */
export interface PublishTarget {
  readonly url: string;
  readonly publishEnv: Readonly<Record<string, string>>;
}

interface Manifest {
  name: string;
  version: string;
  bin?: Record<string, string>;
  publishConfig?: { bin?: Record<string, string>; registry?: string };
  "nx-migrations"?: string | { migrations?: string };
}

const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, "utf8")) as T;

async function mustRun(
  step: string,
  command: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const result = await runCommand(command, args, { cwd, env, timeout: 20 * 60_000 });
  if (result.code !== 0) {
    throw new Failure(
      `${step} failed (\`${describeCommand(command, args)}\` in ${cwd}, ${
        result.timedOut ? "timed out" : `exit ${result.code ?? result.signal}`
      }):\n${tail(result.output)}`,
    );
  }
  return result.output;
}

/** The files in packages/ and the root that decide what is published, if they have uncommitted changes. */
export async function uncommittedChanges(): Promise<string> {
  const result = await runCommand(
    "git",
    ["status", "--porcelain", "--", "packages", "pnpm-workspace.yaml", "pnpm-lock.yaml", "nx.json"],
    { cwd: ROOT, env: cleanEnv() },
  );
  return result.output.trim();
}

/** Which features a checkout has, by the files that make them. */
export function findMissingFeatures(dir: string): Map<Feature, string> {
  const missing = new Map<Feature, string>();
  const packages = readdirSync(path.join(dir, "packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(dir, "packages", entry.name, "package.json"))
    .filter((file) => existsSync(file))
    .map((file) => readJson<Manifest>(file));

  const create = packages.find((manifest) => manifest.name === "create-launchway");
  if (create === undefined) {
    missing.set("create-launchway", "no package named create-launchway in packages/");
  } else if (create.bin?.["create-launchway"] === undefined) {
    missing.set("create-launchway", "create-launchway has no `create-launchway` bin");
  }

  const nxDir = path.join(dir, "packages", "nx");
  const generators = readJson<{ generators?: Record<string, unknown> }>(
    path.join(nxDir, "generators.json"),
  );
  if (generators.generators?.preset === undefined) {
    missing.set("preset", "@launchway/nx has no `preset` generator (packages/nx/generators.json)");
  }

  const migrations = migrationsFile(nxDir);
  if (migrations === undefined) {
    missing.set(
      "update",
      '@launchway/nx declares no migrations ("nx-migrations" in packages/nx/package.json), so `launchway update` has nothing to run',
    );
  } else if (!existsSync(migrations)) {
    missing.set(
      "update",
      `packages/nx/package.json names ${path.relative(nxDir, migrations)} in "nx-migrations", which does not exist`,
    );
  }
  return missing;
}

/** The migrations file @launchway/nx declares in "nx-migrations", if any. */
export function migrationsFile(nxDir: string): string | undefined {
  const field = readJson<Manifest>(path.join(nxDir, "package.json"))["nx-migrations"];
  const file = typeof field === "string" ? field : field?.migrations;
  return file === undefined ? undefined : path.join(nxDir, file);
}

/**
 * A worktree of HEAD in `dir` (which must not exist), installed and built. Installs ignore
 * lifecycle scripts, so git hooks are not reinstalled from the worktree.
 */
export async function prepareSource(dir: string): Promise<Source> {
  const env = cleanEnv();
  const commit = (await mustRun("Reading HEAD", "git", ["rev-parse", "HEAD"], ROOT, env)).trim();
  await mustRun(
    "Creating a worktree of HEAD",
    "git",
    ["worktree", "add", "--detach", dir, commit],
    ROOT,
    env,
  );
  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    await runCommand("git", ["worktree", "remove", "--force", dir], { cwd: ROOT, env });
    await runCommand("git", ["worktree", "prune"], { cwd: ROOT, env });
  };
  // On an interrupted run the worktree is still removed (synchronously, on exit).
  onCleanup(() => {
    if (disposed) return;
    disposed = true;
    try {
      spawnSync("git", ["worktree", "remove", "--force", dir], { cwd: ROOT });
    } catch {
      // Best effort: `git worktree prune` removes it later.
    }
  });

  try {
    await mustRun(
      "Installing the worktree",
      "pnpm",
      ["install", "--frozen-lockfile", "--prefer-offline", "--ignore-scripts"],
      dir,
      env,
    );

    const packages = readdirSync(path.join(dir, "packages"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .filter((entry) => existsSync(path.join(dir, "packages", entry.name, "package.json")))
      .map((entry) => {
        const manifest = readJson<Manifest>(path.join(dir, "packages", entry.name, "package.json"));
        if (manifest.publishConfig?.registry !== undefined) {
          throw new Failure(
            `packages/${entry.name}/package.json sets publishConfig.registry; e2e publishes only to the local registry and refuses to run.`,
          );
        }
        return {
          folder: entry.name,
          name: manifest.name,
          bins: Object.keys(manifest.publishConfig?.bin ?? manifest.bin ?? {}),
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));

    await mustRun(
      "Building the packages",
      "pnpm",
      [
        "exec",
        "nx",
        "run-many",
        "-t",
        "build",
        "-p",
        packages.map((pkg) => pkg.name).join(","),
        "--outputStyle=static",
      ],
      dir,
      env,
    );

    return {
      dir,
      commit,
      packages,
      missing: findMissingFeatures(dir),
      dispose,
      publish: (registry, version, overlay) => publish(dir, packages, registry, version, overlay),
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

async function publish(
  dir: string,
  packages: readonly PublishedPackage[],
  target: PublishTarget,
  version: string,
  overlay?: Overlay,
): Promise<void> {
  const registry = target.url;
  assertLocalRegistry(registry);
  const env = { ...cleanEnv(), pnpm_config_registry: registry, npm_config_registry: registry };
  await mustRun(
    `Setting every package to ${version} (nx release version)`,
    "pnpm",
    ["exec", "nx", "release", "version", version],
    dir,
    env,
  );
  for (const pkg of packages) {
    const manifest = readJson<Manifest>(path.join(dir, "packages", pkg.folder, "package.json"));
    if (manifest.version !== version) {
      throw new Failure(
        `nx release version left ${pkg.name} at ${manifest.version} instead of ${version}: check the "release" block of nx.json (one fixed group of packages/*).`,
      );
    }
  }
  if (overlay !== undefined) {
    overlay(dir, version);
    logOnly(`(overlay applied for ${version})`);
  }
  const tarballs = path.join(dir, ".e2e-tarballs", version);
  mkdirSync(tarballs, { recursive: true });
  for (const pkg of packages) {
    await mustRun(
      `Packing ${pkg.name}@${version}`,
      "pnpm",
      ["pack", "--pack-destination", tarballs],
      path.join(dir, "packages", pkg.folder),
      env,
    );
  }
  try {
    await publishTarballs({
      tarballs,
      expectedNames: packages.map((pkg) => pkg.name),
      version,
      registry,
      tag: "e2e",
      provenance: false,
      // The token reaches only `pnpm publish`.
      env: { ...env, ...target.publishEnv },
      run: (command, args, options) =>
        runCommand(command, args, { ...options, timeout: 20 * 60_000 }),
      log: logOnly,
    });
  } catch (error) {
    throw new Failure(`Publishing ${version} failed: ${(error as Error).message}`);
  }
}
