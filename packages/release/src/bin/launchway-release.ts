#!/usr/bin/env node
/**
 * `launchway-release <command> …`: Launchway's release commands. How far a commit has got, the
 * approvals, each pipeline step's compute, which deploy units a change starts, and the steps of
 * the deploy workflow.
 *
 * Each command runs as its own Node.js process (`node <file> …`), so the command's file is the
 * main module, exactly as when it is run by path. `--help` needs no repository and no AWS access.
 */
import { spawnSync } from "node:child_process";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";

/** The file of each command, relative to this one, without its extension. */
const COMMANDS: Readonly<Record<string, string>> = {
  status: "../status",
  approve: "../approve",
  compute: "../compute",
  affected: "../affected",
  ci: "../ci",
};

export const USAGE = `Usage: launchway-release <command> [options]

Commands:
  status [<sha>] [--json] [--profile <name>]
      How far a commit has got in every pipeline. Read-only, devops account only.
  approve [<sha>] [--env <name>] [--reject "<reason>"] [--json] [--profile <name>]
      Shows the changes waiting for approval, asks, then approves or rejects them.
      Only a person runs it, in their own terminal: agents never approve or reject.
  compute [--days <n>] [--json] [--profile <name>]
      Each pipeline step's compute, run count, duration and estimated cost. Read-only.
  affected --base <sha> [--head <sha>] [--json]
      The deploy units whose pipelines a change starts. No AWS calls.
  ci plan|start [options]
      The steps of the deploy workflow (.github/workflows/deploy.yml).

Run it in the repository (the folder with pnpm-workspace.yaml and nx.json, or below it).`;

/** The commands with a help of their own, which `<command> … --help` shows instead. */
const OWN_HELP = new Set(["approve", "compute"]);

const [command, ...args] = process.argv.slice(2);
// `--help` or `-h` anywhere prints a help and runs nothing, even as an option's value
// (`approve --reject -h`): no command is run with it, so nothing is approved or rejected.
const help = args.some((arg) => arg === "--help" || arg === "-h");
if (command === undefined || command === "--help" || command === "-h" || command === "help") {
  (command === undefined ? console.error : console.log)(USAGE);
  process.exit(command === undefined ? 1 : 0);
}
const file = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
if (help && (file === undefined || !OWN_HELP.has(command))) {
  console.log(USAGE);
  process.exit(0);
}
if (file === undefined) {
  console.error(`launchway-release: unknown command "${command}".\n\n${USAGE}`);
  process.exit(1);
}
// .ts when run from the source (this repository), .js when installed from npm.
const entry = fileURLToPath(new URL(`${file}${extname(import.meta.url)}`, import.meta.url));
// A command's own help gets only `--help`, so the other arguments can't change what it does.
const result = spawnSync(process.execPath, [entry, ...(help ? ["--help"] : args)], {
  stdio: "inherit",
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
