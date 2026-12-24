#!/usr/bin/env node
/**
 * `launchway <command> …`: Launchway's command for a repository. `launchway new …` runs a
 * generator (the same as `pnpm new …`); `launchway update` brings a new Launchway version into
 * the repository (update/update.ts); `launchway github setup` puts it on GitHub and protects
 * main (github/setup.ts; `pnpm github:setup`).
 *
 * Each command runs as its own Node.js process (`node cli.ts …`, `node update/main.ts …`), so
 * that file is the main module, exactly as when it is run by path. `--help` needs no repository.
 */
import { spawnSync } from "node:child_process";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";

export const USAGE = `Usage: launchway <command> [options]

Commands:
  new domain <domain> [--owners "@org/team"]
  new project <domain> <name> --kind api|worker --lang ts|python [--event [<domain>/]<EventName>]
  new event <domain> <EventName> [--producer <project>] [--description "…"]
      Creates a domain, a project (with its pipeline) or an event contract. Every generator
      takes --dry-run; \`launchway new <generator> --help\` lists its options.
  update [--to <version>] [--dry-run] [--yes]
      Raises every @launchway/* package to the latest version (or --to), installs it and runs
      its migrations, leaving the changes uncommitted for review. --dry-run shows what would
      change without touching the repository; \`launchway update --help\` explains more.
  github setup [--dry-run] [--yes]
      Puts the repository on GitHub and protects main (pnpm github:setup): creates it and
      pushes, trusts its numeric IDs if GitHub needs them, and creates the ruleset for main,
      asking before each step. \`launchway github setup --help\` explains more.

Run it in the repository (the folder with pnpm-workspace.yaml and nx.json, or below it).`;

const [command, ...args] = process.argv.slice(2);
const help = args.some((arg) => arg === "--help" || arg === "-h");
if (command === undefined || command === "--help" || command === "-h" || command === "help") {
  (command === undefined ? console.error : console.log)(USAGE);
  process.exit(command === undefined ? 1 : 0);
}
const ENTRIES: Record<string, string> = {
  new: "../cli",
  update: "../update/main",
  github: "../github/main",
};
const target = Object.hasOwn(ENTRIES, command) ? ENTRIES[command] : undefined;
if (target === undefined) {
  (help ? console.log : console.error)(
    help ? USAGE : `launchway: unknown command "${command}".\n\n${USAGE}`,
  );
  process.exit(help ? 0 : 1);
}
// With `--help` or `-h` anywhere, each command shows its own help and does nothing else:
// `update` and `github` get only `--help`; `new` decides (a generator's options from Nx, or its
// usage).
const forwarded = help && (command === "update" || command === "github") ? ["--help"] : args;
// .ts when run from the source (this repository), .js when installed from npm.
const entry = fileURLToPath(new URL(`${target}${extname(import.meta.url)}`, import.meta.url));
const result = spawnSync(process.execPath, [entry, ...forwarded], { stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
