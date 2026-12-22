#!/usr/bin/env node
/**
 * `launchway-check <check> …`: Launchway's repository checks. Dependency boundaries, contract
 * compatibility and the synthesized templates.
 *
 * Each check runs as its own Node.js process (`node <file> …`), so the check's file is the main
 * module, exactly as when it is run by path. `--help` needs no repository and no AWS access.
 */
import { spawnSync } from "node:child_process";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";

/** The file of each check, relative to this one, without its extension. */
const CHECKS: Readonly<Record<string, string>> = {
  boundaries: "../boundaries/main",
  contracts: "../contracts/main",
  lockfiles: "../lockfiles/main",
  templates: "../templates/main",
};

export const USAGE = `Usage: launchway-check <check> [options]

Checks:
  boundaries                The dependency rules, on the Nx graph (TypeScript and Python).
  contracts [--base <ref>]  Breaking changes to OpenAPI documents and event schemas, compared
                            with the merge-base with main.
  lockfiles                 Where dependencies come from: pnpm-lock.yaml only from the npm
                            registry, uv.lock only from PyPI or the repository's folders, and no
                            workspace package with the name of a published package.
  templates                 The synthesized CloudFormation in cdk.out/: no IAM users or access
                            keys, no two APIs with the same base path, cdk-nag ran on every
                            stack. Run it after synth.

Run it in the repository (the folder with pnpm-workspace.yaml and nx.json, or below it).`;

const [check, ...args] = process.argv.slice(2);
// `--help` or `-h` anywhere (`launchway-check contracts --help`) prints the usage and runs nothing.
const help = args.some((arg) => arg === "--help" || arg === "-h");
if (check === undefined || check === "--help" || check === "-h" || check === "help" || help) {
  (check === undefined ? console.error : console.log)(USAGE);
  process.exit(check === undefined ? 1 : 0);
}
const file = CHECKS[check];
if (file === undefined) {
  console.error(`launchway-check: unknown check "${check}".\n\n${USAGE}`);
  process.exit(1);
}
// .ts when run from the source (this repository), .js when installed from npm.
const entry = fileURLToPath(new URL(`${file}${extname(import.meta.url)}`, import.meta.url));
const result = spawnSync(process.execPath, [entry, ...args], { stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
