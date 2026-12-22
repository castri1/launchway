/**
 * `pnpm packages:version <version>`: gives every Launchway package its next version, in a pull
 * request like any other change (dev/release/README.md, decision 0009). It runs Nx Release's
 * version step for the fixed group in nx.json (every project in packages/), with no git commit,
 * tag or changelog, then writes the version into the other files that carry it
 * (`OTHER_VERSION_FILES`) and checks that everything agrees.
 *
 * It refuses a version that is not exact semver, not above 0.0.0 or not above the current one.
 * Publishing is not done here: merging the pull request and pushing the tag `v<version>` starts
 * .github/workflows/publish.yml.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { lockstepVersion, OTHER_VERSION_FILES, readPackages, refuseVersion } from "./versions.ts";

const ROOT = path.resolve(import.meta.dirname, "..", "..");
const USAGE = `Usage: pnpm packages:version <version>

Sets every package in packages/ to <version> (such as 0.1.0 or 1.0.0-rc.1) with Nx Release, for a
pull request. Nothing is committed, tagged or published.`;

/** Runs a command in `cwd`; returns its exit code and output. */
export type Runner = (
  command: string,
  args: readonly string[],
  cwd: string,
) => { readonly status: number | null; readonly output: string };

const defaultRunner: Runner = (command, args, cwd) => {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, NX_DAEMON: "false", NX_NO_CLOUD: "true" },
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    status: result.error === undefined ? result.status : null,
    output: `${result.stdout ?? ""}${result.stderr ?? ""}${result.error?.message ?? ""}`,
  };
};

export class VersionError extends Error {}

/** Writes `version` into a JSON file's top-level "version", keeping the rest of the file as it is. */
export function writeVersionField(file: string, version: string): void {
  const text = readFileSync(file, "utf8");
  const updated = text.replace(/^(\s*"version":\s*)"[^"]*"/m, `$1"${version}"`);
  if (updated === text && !text.includes(`"version": "${version}"`)) {
    throw new VersionError(`${file} has no "version" field to update.`);
  }
  writeFileSync(file, updated);
}

/**
 * Sets every package and every other version file in `root` to `version`. Throws a VersionError,
 * before changing anything, if the version is refused or the packages are not in lockstep.
 * Returns the version the packages had.
 */
export function setVersion(root: string, version: string, run: Runner = defaultRunner): string {
  const current = lockstepVersion(root);
  if ("problems" in current) {
    throw new VersionError(
      `The packages do not share one version (decision 0007), so there is no current version to move from:\n${current.problems.map((line) => `  ${line}`).join("\n")}\nFix: give them all the version they last had in main, then run this again.`,
    );
  }
  const refused = refuseVersion(version, current.version);
  if (refused !== undefined) throw new VersionError(refused);

  const nx = run("pnpm", ["exec", "nx", "release", "version", version], root);
  if (nx.status !== 0) {
    throw new VersionError(
      `\`nx release version ${version}\` failed (exit ${nx.status ?? "error"}):\n${nx.output.trim()}`,
    );
  }
  for (const file of OTHER_VERSION_FILES) writeVersionField(path.join(root, file), version);

  const after = lockstepVersion(root);
  if ("problems" in after || after.version !== version) {
    const lines = "problems" in after ? after.problems : [`every file: ${after.version}`];
    throw new VersionError(
      `After \`nx release version ${version}\` the packages are not all at ${version}:\n${lines.map((line) => `  ${line}`).join("\n")}\nFix: check the "release" block of nx.json (one fixed group of packages/*).`,
    );
  }
  return current.version;
}

function main(argv: readonly string[]): number {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  const [version, ...rest] = argv;
  if (version === undefined || rest.length > 0 || version.startsWith("-")) {
    console.error(USAGE);
    return 2;
  }
  try {
    const before = setVersion(ROOT, version);
    const count = readPackages(ROOT).length;
    console.log(
      `packages:version: ${count} packages moved from ${before} to ${version}, and ${OTHER_VERSION_FILES.join(", ")}.`,
    );
    console.log(
      `Next: open a pull request with these changes. Once it is merged, tag the merge commit on main with v${version} and push the tag; that starts the publish workflow (dev/release/README.md).`,
    );
    return 0;
  } catch (error) {
    if (!(error instanceof VersionError)) throw error;
    console.error(`packages:version: ${error.message}`);
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2));
}
