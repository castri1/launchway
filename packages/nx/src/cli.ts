/**
 * `pnpm new <generator> …`: runs a Launchway generator through Nx (`nx g @launchway/nx:<generator>`).
 *
 *   pnpm new domain <domain>
 *   pnpm new project <domain> <name> --kind api|worker --lang ts|python [--event [<domain>/]<EventName>]
 *   pnpm new event <domain> <EventName> [--producer <project>]
 *
 * Every generator takes `--dry-run` (shows the changes, writes nothing) and asks no questions
 * when its options are given. The options are described in src/<generator>/schema.json.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { findRepoRoot } from "@launchway/config";

const PLUGIN = "@launchway/nx";
const PACKAGE_DIR = path.resolve(import.meta.dirname, "..");

export const USAGE = `Usage:
  pnpm new domain <domain> [--owners "@org/team"]
  pnpm new project <domain> <name> --kind api|worker --lang ts|python [--event [<domain>/]<EventName>]
  pnpm new event <domain> <EventName> [--producer <project>] [--description "…"]

Every generator takes --dry-run (shows the changes, writes nothing). Options of each generator:
\`pnpm new <generator> --help\`, or <generator>/schema.json in @launchway/nx.`;

/**
 * The generators of the plugin, from generators.json, but the preset: it creates a whole
 * repository and only create-launchway runs it.
 */
export function generatorNames(): string[] {
  const manifest = JSON.parse(readFileSync(path.join(PACKAGE_DIR, "generators.json"), "utf8")) as {
    generators: Record<string, unknown>;
  };
  return Object.keys(manifest.generators).filter((name) => name !== "preset");
}

/**
 * The `nx` arguments for `pnpm new <generator> …`. Without a terminal there is nobody to answer
 * a prompt, so a missing option fails instead of waiting.
 */
export function nxArgs(argv: string[], interactive: boolean, generators: string[]): string[] {
  const [generator, ...rest] = argv;
  // `--help` after a generator's name is passed to Nx, which lists the generator's options.
  // Anywhere else (`pnpm new --dry-run --help`) it shows this usage.
  const help = argv.some((arg) => arg === "--help" || arg === "-h");
  if (generator === undefined || (help && !generators.includes(generator))) {
    throw new HelpRequested(USAGE);
  }
  if (!generators.includes(generator)) {
    throw new UsageError(
      `Unknown generator "${generator}". Generators: ${generators.join(", ")}.\n\n${USAGE}`,
    );
  }
  const args = ["g", `${PLUGIN}:${generator}`, ...rest];
  if (!interactive && !rest.some((arg) => /^--(no-)?interactive(=|$)/.test(arg))) {
    args.push("--no-interactive");
  }
  return args;
}

export class UsageError extends Error {}

/** The usage was asked for (or no generator given): printed on stdout, exit code 0. */
export class HelpRequested extends UsageError {}

if (import.meta.main) {
  let args: string[];
  try {
    args = nxArgs(process.argv.slice(2), Boolean(process.stdin.isTTY), generatorNames());
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    const help = error instanceof HelpRequested;
    (help ? console.log : console.error)(error.message);
    process.exit(help ? 0 : 1);
  }
  // The repository the command runs in (pnpm runs root scripts from the root); the usage above
  // needs none.
  const root = findRepoRoot(process.cwd());
  const nx = path.join(root, "node_modules/.bin/nx");
  const result = spawnSync(nx, args, { cwd: root, stdio: "inherit" });
  if (result.error) {
    console.error(`pnpm new: could not run nx (${result.error.message}). Run \`pnpm install\`.`);
    process.exit(1);
  }
  process.exit(result.status ?? 1);
}
