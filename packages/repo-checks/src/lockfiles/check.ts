/**
 * `launchway-check lockfiles`: where the repository's dependencies come from. Every npm package
 * in pnpm-lock.yaml from the npm registry with an integrity hash (and no setting that points pnpm
 * at another registry), every Python package in uv.lock from PyPI with hashed files, links only
 * to workspace packages, and no workspace package with the name of a package installed from a
 * registry.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  checkPackageNames,
  isLaunchwayRepository,
  parseWorkspace,
  workspacePackages,
} from "./names.ts";
import { checkPnpmLock, type LocalTarballs, parsePnpmLock } from "./pnpm-lock.ts";
import { checkRegistrySettings, parseWorkspaceYaml } from "./registries.ts";
import { checkUvLock, readUvLock } from "./uv-lock.ts";

/**
 * A folder whose tarballs of Launchway's own packages pnpm-lock.yaml may use (`file:`). Only
 * `dev/try-preset.ts` sets it, for packages it has just packed and that aren't published.
 */
export const LOCAL_TARBALLS_ENV = "LAUNCHWAY_CHECK_LOCAL_TARBALLS";

export interface LockfilesResult {
  /** What was checked, for the summary: "pnpm-lock.yaml (812 packages)". */
  readonly checked: string[];
  readonly workspacePackages: number;
  readonly problems: string[];
}

function read(root: string, file: string): string | undefined {
  const full = path.join(root, file);
  return existsSync(full) ? readFileSync(full, "utf8") : undefined;
}

export async function checkLockfiles(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
  readUv: (root: string) => unknown = readUvLock,
): Promise<LockfilesResult> {
  const checked: string[] = [];
  const problems: string[] = [];
  const workspaceYaml = parseWorkspaceYaml(read(root, "pnpm-workspace.yaml") ?? "");
  problems.push(...workspaceYaml.problems);
  const workspace = parseWorkspace(workspaceYaml.data);
  const localFolder = env[LOCAL_TARBALLS_ENV];
  const localTarballs: LocalTarballs | undefined =
    localFolder === undefined || localFolder === ""
      ? undefined
      : { folder: path.resolve(localFolder), root };

  let lockedNames = new Set<string>();
  const pnpmLock = read(root, "pnpm-lock.yaml");
  if (pnpmLock === undefined) {
    problems.push(
      "pnpm-lock.yaml is missing: run `pnpm install` and commit pnpm-lock.yaml, so every install gets the same, checked versions.",
    );
  } else {
    try {
      const lock = parsePnpmLock(pnpmLock);
      lockedNames = new Set(lock.packages.map((pkg) => pkg.name));
      problems.push(...checkPnpmLock(lock, "pnpm-lock.yaml", localTarballs));
      checked.push(`pnpm-lock.yaml (${lock.packages.length} packages)`);
    } catch (error) {
      problems.push(
        `pnpm-lock.yaml: ${(error as Error).message}. Run \`pnpm install\` to write it again.`,
      );
    }
  }

  if (existsSync(path.join(root, "uv.lock"))) {
    try {
      const uv = checkUvLock(readUv(root));
      problems.push(...uv.problems);
      checked.push(`uv.lock (${uv.packages} packages)`);
    } catch (error) {
      problems.push(`uv.lock: ${(error as Error).message}`);
    }
  } else if (existsSync(path.join(root, "pyproject.toml"))) {
    problems.push(
      "uv.lock is missing next to pyproject.toml: run `uv lock` and commit uv.lock, so every install gets the same, checked versions.",
    );
  }

  const packages = await workspacePackages(root, workspace);
  problems.push(
    ...checkRegistrySettings(
      root,
      workspaceYaml.data,
      packages.map((pkg) => path.posix.dirname(pkg.file)),
    ),
  );
  const rootManifest: unknown = JSON.parse(read(root, "package.json") ?? "null");
  problems.push(
    ...checkPackageNames({
      packages,
      workspace,
      lockedNames,
      launchwayRepository: isLaunchwayRepository(rootManifest, workspace),
    }),
  );
  return { checked, workspacePackages: packages.length, problems };
}
