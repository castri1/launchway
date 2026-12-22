#!/usr/bin/env node
/**
 * `launchway-run <target>[,<target>…] [project] [-- extra nx args]`: runs Nx targets for every
 * project or for one (the root `pnpm lint`, `pnpm typecheck`, `pnpm test` and `pnpm synth`).
 *
 * The command runs as its own Node.js process (`node run-target.ts …`), so that file is the main
 * module, exactly as when it is run by path. `--help` needs no repository.
 */
import { spawnSync } from "node:child_process";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";

export const USAGE = `Usage: launchway-run <target>[,<target>…] [project] [-- extra nx arguments]

Runs the Nx targets (such as lint,typecheck,test,synth) for every project, or for one project.
An unknown project name fails with the closest names. If the Python environment (.venv) is
missing, it runs \`uv sync --locked\` first.

Run it in the repository (the folder with pnpm-workspace.yaml and nx.json, or below it).`;

const args = process.argv.slice(2);
// `--help` or `-h` anywhere before `--` prints the usage and runs nothing; after `--` it is Nx's.
const end = args.indexOf("--");
const help = (end === -1 ? args : args.slice(0, end)).some(
  (arg) => arg === "--help" || arg === "-h",
);
if (args.length === 0 || help) {
  (args.length === 0 ? console.error : console.log)(USAGE);
  process.exit(args.length === 0 ? 1 : 0);
}
// .ts when run from the source (this repository), .js when installed from npm.
const entry = fileURLToPath(new URL(`../run-target${extname(import.meta.url)}`, import.meta.url));
const result = spawnSync(process.execPath, [entry, ...args], { stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
