/**
 * What `pnpm github:setup` shows: on a terminal, @clack/prompts' frame and its yes/no question,
 * as create-launchway draws them; without one (scripts, agents, CI logs), plain lines wrapped to
 * 80 columns. Colors and symbols follow clack, which leaves colors out for `NO_COLOR` and
 * non-terminals and falls back to ASCII where unicode isn't supported.
 */
import type { Readable, Writable } from "node:stream";
import { cancel, confirm, intro, isCancel, log, note, outro } from "@clack/prompts";

export interface SetupUi {
  intro(title: string): void;
  /** The end, with how it went. */
  outro(message: string): void;
  /** The heading of one of the steps. */
  step(title: string): void;
  info(message: string): void;
  success(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  /** Commands or JSON, shown as they are (never wrapped), so they can be copied. */
  block(lines: readonly string[], title: string): void;
  /** A yes or no question; throws `Cancelled` on Ctrl+C or Escape. */
  confirm(question: string, initial: boolean): Promise<boolean>;
}

/** Ctrl+C or Escape at a question. */
export class Cancelled extends Error {
  constructor() {
    super("Stopped.");
  }
}

/** `text` in lines of at most `width` characters, broken at spaces. */
export function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split("\n")) {
    let line = "";
    for (const word of paragraph.split(" ")) {
      if (line !== "" && line.length + 1 + word.length > width) {
        lines.push(line);
        line = word;
      } else {
        line = line === "" ? word : `${line} ${word}`;
      }
    }
    lines.push(line);
  }
  return lines;
}

const WIDTH = 80;

/**
 * Plain lines. There is nobody to ask without a terminal, so `confirm` is never reached there
 * (the command needs `--yes` or `--dry-run`); it answers no to be safe.
 */
export function plainUi(out: Writable, err: Writable): SetupUi {
  const write = (stream: Writable, text: string, indent = "") => {
    for (const line of wrap(text, WIDTH - indent.length)) stream.write(`${indent}${line}\n`);
  };
  return {
    intro: (title) => write(out, title),
    outro(message) {
      out.write("\n");
      write(out, message);
    },
    step(title) {
      out.write("\n");
      write(out, title);
    },
    info: (message) => write(out, message, "   "),
    success: (message) => write(out, message, "   "),
    warn: (message) => write(out, `Warning: ${message}`, "   "),
    error: (message) => write(err, `github:setup: ${message}`),
    block(lines, title) {
      write(out, `${title}`, "   ");
      for (const line of lines) out.write(`     ${line}\n`);
    },
    confirm: async () => false,
  };
}

/** clack's frame on `output`, its questions read from `input`. */
export function clackUi(input: Readable, output: Writable, err: Writable): SetupUi {
  const options = { input, output };
  // A pseudo-terminal can report 0 columns.
  const columns = () => (output as { columns?: number }).columns || WIDTH;
  const fit = (message: string) => wrap(message, Math.max(20, columns() - 4)).join("\n");
  return {
    intro: (title) => intro(title, options),
    // The end line ("└  …") has no bar after its first line: the rest are indented to match.
    outro: (message) => outro(fit(message).split("\n").join("\n   "), options),
    step: (title) => log.step(fit(title), options),
    info: (message) => log.message(fit(message), options),
    success: (message) => log.success(fit(message), options),
    warn: (message) => log.warn(fit(message), options),
    error: (message) => log.error(fit(message), { output: err }),
    block: (lines, title) => note(lines.join("\n"), title, options),
    async confirm(message, initial) {
      const answer = await confirm({ message, initialValue: initial, ...options });
      if (isCancel(answer)) {
        cancel("Stopped. The steps already done stay done.", options);
        throw new Cancelled();
      }
      return answer;
    },
  };
}
