/**
 * `launchway update …`: the entry point the `launchway` bin runs as its own process. The work is
 * in update.ts; this file gives it the real commands, the terminal and the repository.
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { findRepoRoot } from "@launchway/config";
import { parseArgs, type Runner, UpdateError, USAGE, update } from "./update.ts";

/**
 * Runs a command without a shell. With `stream`, its output is shown as it comes and captured
 * too (Nx's output carries the migrations' manual steps).
 */
export const spawnRunner: Runner = (command, args, options) =>
  new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      if (options.stream) process.stdout.write(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
      if (options.stream) process.stderr.write(chunk);
    });
    child.on("error", (error) => resolve({ status: 127, stdout, stderr: error.message }));
    child.on("close", (code) => resolve({ status: code ?? 1, stdout, stderr }));
  });

async function ask(question: string): Promise<boolean> {
  const readline = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^(y|yes)$/i.test((await readline.question(question)).trim());
  } finally {
    readline.close();
  }
}

async function main(argv: readonly string[]): Promise<number> {
  let options: ReturnType<typeof parseArgs>;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof UpdateError)) throw error;
    console.error(`launchway update: ${error.message}`);
    return 1;
  }
  if (options === "help") {
    console.log(USAGE);
    return 0;
  }
  let root: string;
  try {
    root = findRepoRoot(process.cwd());
  } catch (error) {
    console.error(`launchway update: ${(error as Error).message}`);
    return 1;
  }
  return update(root, options, {
    run: spawnRunner,
    confirm: process.stdin.isTTY ? ask : undefined,
    log: (text) => console.log(text),
    error: (text) => console.error(text),
  });
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
