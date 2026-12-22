#!/usr/bin/env node
/**
 * `launchway-knowledge [--check] [--no-synth]`: writes the knowledge catalog (docs/catalog/) from
 * the code, or checks that the committed one is current.
 *
 * The command runs as its own Node.js process (`node main.ts …`), so that file is the main
 * module, exactly as when it is run by path. `--help` needs no repository.
 */
import { spawnSync } from "node:child_process";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";

export const USAGE = `Usage: launchway-knowledge [--check] [--no-synth]

Writes docs/catalog/catalog.json and docs/catalog/README.md from the code: domains, projects,
HTTP routes, events, functions, data stores, suppressed checks and owners.

  --check     Writes nothing; fails if the committed catalog differs from what the code gives.
  --no-synth  Uses the templates already in cdk.out/ instead of running \`pnpm synth\` first.

Run it in the repository (the folder with pnpm-workspace.yaml and nx.json, or below it).`;

const args = process.argv.slice(2);
if (args.some((arg) => arg === "--help" || arg === "-h")) {
  console.log(USAGE);
  process.exit(0);
}
// .ts when run from the source (this repository), .js when installed from npm.
const entry = fileURLToPath(new URL(`../main${extname(import.meta.url)}`, import.meta.url));
const result = spawnSync(process.execPath, [entry, ...args], { stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
