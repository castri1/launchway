/**
 * The one way platform tools start other programs (`git`, `aws`, `cdk`, `nx`, `uv`), and the one
 * way they ask the person something. Both are interfaces so that tests pass fakes
 * (`@launchway/platform-shared/testing`) and never start a real program or call AWS;
 * `processRunner` and `terminalPrompter` are the real implementations.
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";

export interface RunOptions {
  /** Working directory. Defaults to the repository root. */
  readonly cwd?: string;
  /**
   * `true` collects stdout and stderr and returns them; `false` (the default) lets the program
   * write straight to the terminal and read from it, as `cdk deploy` does for its approval prompt.
   */
  readonly capture?: boolean;
}

export interface RunResult {
  /** The exit code; 127 when the program could not be started. */
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface CommandRunner {
  run(command: string, args: readonly string[], options?: RunOptions): Promise<RunResult>;
}

export interface Prompter {
  /** Asks a yes/no question; only `y` or `yes` counts as yes. */
  confirm(question: string): Promise<boolean>;
  /** Asks the person to pick one of `options` and returns it. */
  choose(question: string, options: readonly string[]): Promise<string>;
  /** Asks for free text and returns it trimmed; empty without a terminal. */
  ask(question: string): Promise<string>;
}

/**
 * Removes credential variables from the environment of child programs, so that `aws` and `cdk`
 * use the `--profile` that was checked and not keys left in the shell. Their values are never read.
 */
export function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy = { ...env };
  for (const name of [
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_SECURITY_TOKEN",
    "AWS_PROFILE",
    "AWS_DEFAULT_PROFILE",
  ]) {
    delete copy[name];
  }
  return copy;
}

/** Starts real programs. */
export function processRunner(root: string): CommandRunner {
  return {
    run(command, args, options = {}) {
      return new Promise((resolve) => {
        const child = spawn(command, args, {
          cwd: options.cwd ?? root,
          env: childEnv(process.env),
          stdio: options.capture ? ["ignore", "pipe", "pipe"] : "inherit",
        });
        let stdout = "";
        let stderr = "";
        child.stdout?.on("data", (chunk) => {
          stdout += chunk;
        });
        child.stderr?.on("data", (chunk) => {
          stderr += chunk;
        });
        child.on("error", (error: NodeJS.ErrnoException) => {
          resolve({ status: error.code === "ENOENT" ? 127 : 1, stdout, stderr: error.message });
        });
        child.on("close", (code) => resolve({ status: code ?? 1, stdout, stderr }));
      });
    },
  };
}

/** Asks on the terminal. Without a terminal, questions are answered "no". */
export function terminalPrompter(): Prompter {
  const ask = async (question: string): Promise<string> => {
    if (!process.stdin.isTTY) return "";
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return (await rl.question(question)).trim();
    } finally {
      rl.close();
    }
  };
  return {
    ask,
    async confirm(question) {
      const answer = (await ask(`${question} [y/N] `)).toLowerCase();
      return answer === "y" || answer === "yes";
    },
    async choose(question, options) {
      const list = options.map((option, i) => `  ${i + 1}. ${option}`).join("\n");
      for (;;) {
        const answer = await ask(`${question}\n${list}\nNumber: `);
        if (answer === "") {
          throw new Error(
            "nothing was chosen. Fix: run the command in a terminal and type a number, or pass --profile <name>.",
          );
        }
        const picked = options[Number(answer) - 1];
        if (picked !== undefined) return picked;
        console.log(`Type a number from 1 to ${options.length}.`);
      }
    },
  };
}
