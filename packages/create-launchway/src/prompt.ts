/**
 * Questions on a terminal, with `node:readline/promises`. Every question shows its default in
 * brackets; Enter takes it. Tests pass a stream of typed lines instead of the terminal.
 */
import { createInterface, type Interface } from "node:readline/promises";
import type { Readable, Writable } from "node:stream";

export interface Choice<T> {
  readonly label: string;
  readonly value: T;
}

export class InputEnded extends Error {}

export interface Prompt {
  /** Free text. Empty takes `default`; `check` returns a problem to ask again with. */
  ask(
    question: string,
    options?: { default?: string; check?: (answer: string) => string | undefined },
  ): Promise<string>;
  /** Yes or no; Enter takes `defaultYes`. */
  confirm(question: string, defaultYes: boolean): Promise<boolean>;
  /** One of a numbered list; Enter takes the choice at `defaultIndex` (0-based) when given. */
  choose<T>(question: string, choices: readonly Choice<T>[], defaultIndex?: number): Promise<T>;
  close(): void;
}

/**
 * A prompt that reads lines from `input` and writes questions to `output`. On a terminal
 * readline echoes what is typed; otherwise (a pipe, a test) the answer is echoed after the
 * question, so the output reads like the session.
 */
export function linePrompt(input: Readable, output: Writable): Prompt {
  const terminal = (input as { isTTY?: boolean }).isTTY === true;
  const rl: Interface = createInterface({ input, output, terminal });
  const lines: string[] = [];
  const waiting: ((line: string | undefined) => void)[] = [];
  let ended = false;
  let interrupted = false;
  // Ctrl+C: readline would only pause without a listener, and the question would wait forever.
  rl.on("SIGINT", () => {
    interrupted = true;
    rl.close();
  });
  rl.on("line", (line) => {
    const next = waiting.shift();
    if (next) next(line);
    else lines.push(line);
  });
  rl.on("close", () => {
    ended = true;
    for (const next of waiting.splice(0)) next(undefined);
  });

  const nextLine = (question: string): Promise<string> =>
    new Promise((resolve, reject) => {
      const take = (line: string | undefined) => {
        if (line === undefined) {
          output.write("\n");
          reject(
            new InputEnded(
              interrupted
                ? "stopped (Ctrl+C). Nothing was created."
                : `the input ended before "${question.trim()}" was answered.`,
            ),
          );
          return;
        }
        if (!terminal) output.write(`${line}\n`);
        resolve(line.trim());
      };
      const ready = lines.shift();
      if (ready !== undefined) take(ready);
      else if (ended) take(undefined);
      else waiting.push(take);
    });

  const prompt = async (text: string): Promise<string> => {
    // The last line is readline's prompt, so it is redrawn with what is typed.
    const cut = text.lastIndexOf("\n");
    if (ended) {
      // The input has closed (a pipe that was read to the end): readline can't prompt any more.
      output.write(text);
    } else {
      if (cut !== -1) output.write(text.slice(0, cut + 1));
      rl.setPrompt(text.slice(cut + 1));
      rl.prompt();
    }
    return nextLine(text);
  };

  return {
    async ask(question, options = {}) {
      const suffix = options.default === undefined ? "" : ` [${options.default}]`;
      for (;;) {
        const typed = await prompt(`${question}${suffix}: `);
        const answer = typed === "" ? (options.default ?? "") : typed;
        const problem = options.check?.(answer);
        if (problem === undefined) return answer;
        output.write(`  ${problem}\n`);
      }
    },
    async confirm(question, defaultYes) {
      for (;;) {
        const typed = (await prompt(`${question} [${defaultYes ? "Y/n" : "y/N"}]: `)).toLowerCase();
        if (typed === "") return defaultYes;
        if (typed === "y" || typed === "yes") return true;
        if (typed === "n" || typed === "no") return false;
        output.write("  Type y or n.\n");
      }
    },
    async choose(question, choices, defaultIndex) {
      const list = choices.map((choice, i) => `  ${i + 1}. ${choice.label}`).join("\n");
      const suffix = defaultIndex === undefined ? "" : ` [${defaultIndex + 1}]`;
      for (;;) {
        const typed = await prompt(`${question}\n${list}\nChoose a number${suffix}: `);
        const index = typed === "" && defaultIndex !== undefined ? defaultIndex : Number(typed) - 1;
        const picked = Number.isInteger(index) ? choices[index] : undefined;
        if (picked !== undefined) return picked.value;
        output.write(`  Type a number from 1 to ${choices.length}.\n`);
      }
    },
    close() {
      rl.close();
    },
  };
}
