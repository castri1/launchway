/**
 * The versions a new repository starts with, fixed when this package is built so that creating
 * a repository never looks anything up on the network. `versions.test.ts` fails when they drift
 * from the Launchway repository's own (`packageManager` in package.json, `nx` in the catalog of
 * pnpm-workspace.yaml): update them here in the same pull request.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

/** The pnpm of the new repository's `packageManager` field. */
export const PNPM_VERSION = "12.30.1";

/** The Nx installed before the preset runs (`pnpm add -D nx@…`). */
export const NX_VERSION = "24.1.1";

/**
 * create-launchway's own version, which is also the version of `@launchway/nx` it installs
 * (Launchway's packages are released in lockstep). Read from this package's package.json, one
 * folder up from both src/ and dist/.
 */
export function ownVersion(): string {
  const manifest = JSON.parse(
    readFileSync(path.join(import.meta.dirname, "..", "package.json"), "utf8"),
  ) as { version: string };
  return manifest.version;
}
