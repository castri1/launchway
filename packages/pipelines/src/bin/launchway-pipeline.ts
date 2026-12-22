#!/usr/bin/env node
/**
 * `launchway-pipeline <command> …`: the commands the pipelines' steps run.
 *
 * Each command runs as its own Node.js process (`node <file> …`), so the command's file is the
 * main module, exactly as when it is run by path. `--help` needs no repository and no AWS access.
 */
import { spawnSync } from "node:child_process";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";

/** The file of each command, relative to this one, without its extension. */
const COMMANDS: Readonly<Record<string, string>> = {
  "unit-projects": "../../scripts/unit-projects",
  "copy-steps": "../../scripts/copy-steps",
};

export const USAGE = `Usage: launchway-pipeline <command> [options]

Commands:
  unit-projects <graph.json> <unit>
      Prints a deploy unit and every project it depends on, comma-separated, read from the
      file \`nx graph --file=<graph.json>\` writes. A pipeline's Build step checks that list.
  copy-steps <outdir>
      Copies the scripts the Prepare and Deploy steps run (stacks-for.ts, change-sets.ts) into
      a pipeline's build output, as TypeScript sources that Node runs there.`;

const [command, ...args] = process.argv.slice(2);
// `--help` or `-h` anywhere (`launchway-pipeline copy-steps --help`) prints the usage and runs nothing.
const help = args.some((arg) => arg === "--help" || arg === "-h");
if (
  command === undefined ||
  command === "--help" ||
  command === "-h" ||
  command === "help" ||
  help
) {
  (command === undefined ? console.error : console.log)(USAGE);
  process.exit(command === undefined ? 1 : 0);
}
const file = COMMANDS[command];
if (file === undefined) {
  console.error(`launchway-pipeline: unknown command "${command}".\n\n${USAGE}`);
  process.exit(1);
}
// .ts when run from the source (this repository), .js when installed from npm.
const entry = fileURLToPath(new URL(`${file}${extname(import.meta.url)}`, import.meta.url));
const result = spawnSync(process.execPath, [entry, ...args], { stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
