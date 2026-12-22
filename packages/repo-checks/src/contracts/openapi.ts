import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

/**
 * The tool's own, empty oasdiff configuration. Passed explicitly so that oasdiff never reads an
 * `.oasdiff.*` file from the repository being checked.
 */
export const OASDIFF_CONFIG = path.resolve(import.meta.dirname, "../../oasdiff.yaml");

export const INSTALL_COMMAND =
  "bash node_modules/@launchway/repo-checks/scripts/install-oasdiff.sh";

/** Where the installer puts oasdiff, relative to the repository root. */
export function oasdiffPath(toolsRoot: string): string {
  return path.join(toolsRoot, ".tools", "bin", "oasdiff");
}

export interface OasdiffChange {
  id: string;
  text: string;
  comment?: string;
  /** 3 = error (breaking), 2 = warning, 1 = info. */
  level: number;
  operation?: string;
  path?: string;
  section?: string;
}

export class OasdiffMissingError extends Error {
  constructor(binary: string) {
    super(
      `oasdiff is not installed (expected at ${binary}), so OpenAPI documents cannot be compared. ` +
        `Fix: run \`${INSTALL_COMMAND}\` from the repository root, then run the check again.`,
    );
  }
}

/**
 * Runs `oasdiff breaking` on the document as it was in `sha` and as it is now in the working tree.
 * oasdiff reads the base straight from git (`<sha>:<file>`), so relative `$ref`s resolve in both.
 */
export function runOasdiff(
  binary: string,
  root: string,
  sha: string,
  file: string,
): OasdiffChange[] {
  if (!existsSync(binary)) throw new OasdiffMissingError(binary);
  const result = spawnSync(
    binary,
    [
      "breaking",
      `${sha}:${file}`,
      file,
      "--config",
      OASDIFF_CONFIG,
      "--fail-on",
      "ERR",
      "--format",
      "json",
    ],
    { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (result.error) throw result.error;
  // Exit 0: nothing at ERR level; exit 1: at least one ERR. Anything else is a failure to run.
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(
      `oasdiff could not compare ${file} (exit ${result.status}): ${result.stderr.trim() || result.stdout.trim()}`,
    );
  }
  const output = result.stdout.trim();
  return output === "" ? [] : (JSON.parse(output) as OasdiffChange[]);
}
