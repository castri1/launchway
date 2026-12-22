/**
 * Workspace packages must not take the name of a package that is installed from a registry:
 * pnpm could install one in place of the other, in either direction.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { findFiles, matchesAny } from "../shared/files.ts";
import { isLaunchwayPackageName } from "./pnpm-lock.ts";

/** What the check needs from pnpm-workspace.yaml. */
export interface Workspace {
  /** The `packages:` globs, negations included (`!…`). */
  readonly packages: string[];
  /** Every catalog entry, default and named: package name → specifier. */
  readonly catalog: { readonly catalog: string; readonly name: string; readonly value: string }[];
}

export interface WorkspacePackage {
  /** Repository-relative path of its package.json. */
  readonly file: string;
  readonly name: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The `packages:`, `catalog:` and `catalogs:` of a pnpm-workspace.yaml, as read by `parseWorkspaceYaml()`. */
export function parseWorkspace(data: unknown): Workspace {
  if (!isRecord(data)) return { packages: [], catalog: [] };
  const packages = Array.isArray(data.packages)
    ? data.packages.filter((glob): glob is string => typeof glob === "string")
    : [];
  const catalog: Workspace["catalog"][number][] = [];
  const add = (name: string, entries: unknown) => {
    if (!isRecord(entries)) return;
    for (const [pkg, value] of Object.entries(entries)) {
      catalog.push({ catalog: name, name: pkg, value: String(value) });
    }
  };
  add("default", data.catalog);
  if (isRecord(data.catalogs)) {
    for (const [name, entries] of Object.entries(data.catalogs)) add(name, entries);
  }
  return { packages, catalog };
}

/** Every package.json the workspace's `packages:` globs match, with its name. */
export async function workspacePackages(
  root: string,
  workspace: Workspace,
): Promise<WorkspacePackage[]> {
  const include = workspace.packages.filter((glob) => !glob.startsWith("!"));
  const exclude = workspace.packages.filter((glob) => glob.startsWith("!")).map((g) => g.slice(1));
  const manifests = await findFiles(
    root,
    include.map((glob) => path.posix.join(glob, "package.json")),
  );
  const result: WorkspacePackage[] = [];
  for (const file of manifests) {
    if (matchesAny(path.posix.dirname(file), exclude)) continue;
    const manifest: unknown = JSON.parse(readFileSync(path.join(root, file), "utf8"));
    if (isRecord(manifest) && typeof manifest.name === "string") {
      result.push({ file, name: manifest.name });
    }
  }
  return result;
}

/**
 * Launchway's own repository is where `@launchway/*` and `create-launchway` are developed, in
 * `packages/`: its root package.json is named `launchway` and its workspace lists `packages/*`.
 */
export function isLaunchwayRepository(rootManifest: unknown, workspace: Workspace): boolean {
  return (
    isRecord(rootManifest) &&
    rootManifest.name === "launchway" &&
    workspace.packages.includes("packages/*")
  );
}

const RENAME =
  'Rename the workspace package (its package.json "name" and every dependency on it), for example to "@<domain>/<name>".';

/** One problem per workspace package that takes the name of a package installed from a registry. */
export function checkPackageNames(options: {
  readonly packages: readonly WorkspacePackage[];
  readonly workspace: Workspace;
  /** Names of the packages in pnpm-lock.yaml's `packages:`: third-party, from the registry. */
  readonly lockedNames: ReadonlySet<string>;
  readonly launchwayRepository: boolean;
}): string[] {
  const problems: string[] = [];
  for (const pkg of options.packages) {
    const own =
      options.launchwayRepository && path.posix.matchesGlob(pkg.file, "packages/*/package.json");
    if (isLaunchwayPackageName(pkg.name) && !own) {
      problems.push(
        `${pkg.file}: the workspace package "${pkg.name}" takes a name of Launchway's published packages (@launchway/*, create-launchway), so pnpm could install one in place of the other. ${RENAME}`,
      );
    }
    for (const entry of options.workspace.catalog) {
      if (entry.name !== pkg.name || entry.value.startsWith("workspace:")) continue;
      const where = entry.catalog === "default" ? "catalog" : `catalogs.${entry.catalog}`;
      problems.push(
        `${pkg.file}: the workspace package "${pkg.name}" has the name of the pnpm-workspace.yaml ${where} entry "${pkg.name}: ${entry.value}", which is installed from the npm registry. ${RENAME}`,
      );
    }
    if (options.lockedNames.has(pkg.name)) {
      problems.push(
        `${pkg.file}: the workspace package "${pkg.name}" has the name of a third-party package in pnpm-lock.yaml, installed from the npm registry. ${RENAME}`,
      );
    }
  }
  return problems;
}
