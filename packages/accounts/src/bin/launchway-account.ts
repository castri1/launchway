#!/usr/bin/env node
/**
 * `launchway-account bootstrap|deploy <account> …`: sets up an AWS account from a laptop. Only a
 * person runs it, never an agent or CI.
 *
 * The command runs as its own Node.js process (`node scripts/account.ts …`), so that file is the
 * main module, exactly as when it is run by path. `--help` needs no repository and no AWS access.
 */
import { spawnSync } from "node:child_process";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";

export const USAGE = `Usage: launchway-account bootstrap <account> [--yes] [--allow-dirty] [--profile <name>]
       launchway-account deploy <account> [--yes] [--allow-dirty] [--profile <name>]

  bootstrap  Bootstraps CDK in the account.
  deploy     Deploys the account's stacks; for the devops account, the pipelines too.

Both ask before they change anything, unless --yes is given.

Only a person runs it, from a laptop, signed in to the account: agents never do. Run it in the
repository (the folder with pnpm-workspace.yaml and nx.json, or below it).`;

const args = process.argv.slice(2);
// `--help` anywhere (`pnpm account:deploy staging --help`) prints the usage and changes nothing.
// `--profile -h` is help too: a profile name can't start with "-".
if (
  args.length === 0 ||
  args[0] === "help" ||
  args.some((arg) => arg === "--help" || arg === "-h")
) {
  (args.length === 0 ? console.error : console.log)(USAGE);
  process.exit(args.length === 0 ? 1 : 0);
}
// .ts when run from the source (this repository), .js when installed from npm.
const entry = fileURLToPath(
  new URL(`../../scripts/account${extname(import.meta.url)}`, import.meta.url),
);
const result = spawnSync(process.execPath, [entry, ...args], { stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
