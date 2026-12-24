/**
 * `launchway github setup …` (`pnpm github:setup` in a repository): the entry point the
 * `launchway` bin runs as its own process. The work is in setup.ts; this file gives it the real
 * commands, the terminal, the repository and its config.
 */
import { spawn } from "node:child_process";
import { findRepoRoot, loadRepoConfig } from "@launchway/config";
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
 * in its arguments.
 */
export function spawnRun(cwd: string): Run {
  return (command, args, options = {}) =>
    new Promise((resolve) => {
      const child = spawn(command, args, {
        cwd,
        env: { ...process.env, GH_PROMPT_DISABLED: "1" },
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
    });
  } catch (error) {
    if (error instanceof Cancelled) return 130;
    throw error;
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
