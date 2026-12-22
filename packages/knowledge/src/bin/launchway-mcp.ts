#!/usr/bin/env node
/**
 * `launchway-mcp`: the `launchway` MCP server (stdio), which answers read-only questions about
 * the repository from its knowledge catalog. An MCP client starts it in the repository.
 *
 * The server runs as its own Node.js process (`node mcp.ts`), so that file is the main module,
 * exactly as when it is run by path. `--help` needs no repository.
 */
import { spawnSync } from "node:child_process";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";

export const USAGE = `Usage: launchway-mcp

The launchway MCP server, on stdio: list_domains, describe_project, find_event, who_owns and
search, answered from docs/catalog/catalog.json (written by launchway-knowledge). Register it in
the repository's .mcp.json; the client starts it in the repository.`;

if (process.argv.slice(2).some((arg) => arg === "--help" || arg === "-h")) {
  console.log(USAGE);
  process.exit(0);
}
// .ts when run from the source (this repository), .js when installed from npm.
const entry = fileURLToPath(new URL(`../mcp${extname(import.meta.url)}`, import.meta.url));
const result = spawnSync(process.execPath, [entry, ...process.argv.slice(2)], {
  stdio: "inherit",
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
