/**
 * `launchway github setup …` (`pnpm github:setup` in a repository): the entry point the
 * `launchway` bin runs as its own process. The work is in setup.ts; this file gives it the real
 * commands, the terminal, the repository and its config.
 */
import { spawn } from "node:child_process";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import { findRepoRoot, loadRepoConfig } from "@launchway/config";
import type { GitHubIds } from "./config-file.ts";
import {
  NO_TERMINAL,
  parseSetupArgs,
  type Run,
  SetupUsageError,
  setupGitHub,
  USAGE,
} from "./setup.ts";
import { Cancelled, clackUi, plainUi } from "./ui.ts";

/**
 * Runs a command in `cwd` without a shell. Its output is captured, and with `show` also written
 * as it comes; with `input`, that is its standard input. `gh` gets no prompts: every answer is
 * in its arguments, and it talks to github.com only, whatever GH_HOST the person has set.
 */
export function spawnRun(cwd: string): Run {
  return (command, args, options = {}) =>
    new Promise((resolve) => {
      const child = spawn(command, args, {
        cwd,
        env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_HOST: "github.com" },
        stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
        if (options.show) process.stdout.write(chunk);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
        if (options.show) process.stderr.write(chunk);
      });
      if (options.input !== undefined) child.stdin?.end(options.input);
      child.on("error", (error) => resolve({ status: 127, stdout, stderr: error.message }));
      child.on("close", (code) => resolve({ status: code ?? 1, stdout, stderr }));
    });
}

/**
 * Loads the config of the repository at `root` again, in a new Node.js process (read-ids.ts),
 * and returns its `devops.github.ids`. In this process the first load stays in the module cache.
 */
export function readIdsFresh(root: string): () => Promise<GitHubIds | undefined> {
  // .ts when run from the source (this repository), .js when installed from npm.
  const script = fileURLToPath(new URL(`./read-ids${extname(import.meta.url)}`, import.meta.url));
  const run = spawnRun(root);
  return async () => {
    const result = await run(process.execPath, [script]);
    if (result.status !== 0) {
      throw new Error(result.stderr.trim() || `exit code ${result.status}`);
    }
    const ids = JSON.parse(result.stdout) as unknown;
    if (ids === null) return undefined;
    const { owner, repo } = ids as { owner?: unknown; repo?: unknown };
    if (typeof owner !== "number" || typeof repo !== "number") {
      throw new Error(`devops.github.ids isn't { owner: <number>, repo: <number> }`);
    }
    return { owner, repo };
  };
}

async function main(argv: readonly string[]): Promise<number> {
  let options: ReturnType<typeof parseSetupArgs>;
  try {
    options = parseSetupArgs(argv);
  } catch (error) {
    if (!(error instanceof SetupUsageError)) throw error;
    console.error(`launchway github: ${error.message}\n\n${USAGE}`);
    return 2;
  }
  if (options === "help") {
    console.log(USAGE);
    return 0;
  }
  const interactive = process.stdin.isTTY === true && process.stdout.isTTY === true;
  if (!options.dryRun && !options.yes && !interactive) {
    console.error(`github:setup: ${NO_TERMINAL}`);
    return 2;
  }
  let root: string;
  let config: Awaited<ReturnType<typeof loadRepoConfig>>;
  try {
    root = findRepoRoot(process.cwd());
    config = await loadRepoConfig(root);
  } catch (error) {
    console.error(`github:setup: ${(error as Error).message}`);
    return 1;
  }
  const ui = interactive
    ? clackUi(process.stdin, process.stdout, process.stderr)
    : plainUi(process.stdout, process.stderr);
  try {
    return await setupGitHub(options, {
      root,
      github: config.devops.github,
      run: spawnRun(root),
      ui,
      interactive,
      readIds: readIdsFresh(root),
    });
  } catch (error) {
    if (error instanceof Cancelled) return 130;
    throw error;
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
