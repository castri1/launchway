/**
 * How generated projects depend on the Launchway packages (`@launchway/cdk-patterns`,
 * `@launchway/common`, `@launchway/flags`): the version specifier in their package.json, the
 * TypeScript project reference in their tsconfig.json, and the path to a file a package ships
 * (such as a JSON Schema). These functions are the only place that decides it.
 *
 * The specifier is always `catalog:`: the repository's catalog (pnpm-workspace.yaml) holds the
 * version, `workspace:*` in the repository that develops the packages and the published version
 * in a repository that installs them from npm. A file a package ships is in `packages/<name>/` in
 * the first and in `node_modules/@launchway/<name>/` in the second, and only the first has a
 * TypeScript project to reference.
 */
import path from "node:path";
import type { Tree } from "@nx/devkit";

/** The folder of each Launchway package the generated projects use, from the repository root. */
export const LAUNCHWAY_PACKAGE_FOLDERS: Readonly<Record<string, string>> = {
  "@launchway/cdk-patterns": "packages/cdk-patterns",
  "@launchway/common": "packages/common",
  "@launchway/flags": "packages/flags",
};

function folderOf(packageName: string): string {
  const folder = LAUNCHWAY_PACKAGE_FOLDERS[packageName];
  if (folder === undefined) {
    throw new Error(
      `${packageName} is not a Launchway package the generators know: add it to LAUNCHWAY_PACKAGE_FOLDERS in packages/nx/src/shared/launchway.ts.`,
    );
  }
  return folder;
}

/** The version specifier of a Launchway package in a generated project's package.json. */
export function launchwayDependencySpecifier(_tree: Tree, packageName: string): string {
  folderOf(packageName);
  return "catalog:";
}

/**
 * The tsconfig.json project reference from a generated project's folder to a Launchway package,
 * such as `../../../../../packages/cdk-patterns`, when the repository develops the package (the
 * folder has a package.json). Undefined when it installs the package from npm: there is no
 * project to reference, and TypeScript reads the package's declarations from node_modules.
 */
export function launchwayTsReference(
  tree: Tree,
  fromFolder: string,
  packageName: string,
): string | undefined {
  const folder = folderOf(packageName);
  if (!tree.exists(`${folder}/package.json`)) return undefined;
  return path.posix.relative(fromFolder, folder);
}

/**
 * The path from a generated file's folder to a file a Launchway package ships, such as
 * `../../../packages/cdk-patterns/schemas/flags.schema.json` for a domain's flags.json. It
 * points into `packages/<name>/` when the repository develops the package (the folder has a
 * package.json), and into `node_modules/@launchway/<name>/` when it installs it from npm.
 */
export function launchwaySchemaPath(
  tree: Tree,
  fromFolder: string,
  packageName: string,
  file: string,
): string {
  const folder = folderOf(packageName);
  const base = tree.exists(`${folder}/package.json`) ? folder : `node_modules/${packageName}`;
  return path.posix.relative(fromFolder, `${base}/${file}`);
}
