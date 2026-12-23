/**
 * The questions on a terminal, with @clack/prompts: text with a placeholder or a default, yes or
 * no, and a choice moved with the arrow keys. Ctrl+C (or Escape) on any question throws
 * `Cancelled`, which ends the command with exit code 130 and nothing created. The tests answer
 * through the same interface with a script (`test-helpers.ts`), and drive `clackPrompt` itself
 * with keystrokes (`prompt.test.ts`).
 */
import type { Readable, Writable } from "node:stream";
import { styleText } from "node:util";
import { confirm, isCancel, multiselect, S_BAR, select, text } from "@clack/prompts";
import { columnsOf, wrapWords } from "./ui.ts";

export interface Option<T> {
  readonly value: T;
  readonly label: string;
  /** Shown beside the option while it is highlighted. */
  readonly hint?: string;
}

export interface TextOptions {
  /** Shown dimmed while nothing is typed; Enter takes `default`, if there is one. */
  readonly placeholder?: string;
  /** What an empty answer means. */
  readonly default?: string;
  /** A problem with the answer, to show and ask again; undefined when it is fine. */
  readonly check?: (answer: string) => string | undefined;
}

/** Every question is one line; later lines of `message` explain it. */
export interface Prompt {
  /** Free text, trimmed. */
  text(message: string, options?: TextOptions): Promise<string>;
  /** Yes or no; Enter takes `defaultYes`. */
  confirm(message: string, defaultYes: boolean): Promise<boolean>;
  /** One of `options`; the highlight starts at `initial` when given. */
  select<T>(message: string, options: readonly Option<T>[], initial?: T): Promise<T>;
  /** Any of `options`, none included: Space toggles one, Enter answers; `initial` start checked. */
  multiselect<T>(
    message: string,
    options: readonly Option<T>[],
    initial?: readonly T[],
  ): Promise<T[]>;
}

/** The person stopped the questions (Ctrl+C or Escape). */
export class Cancelled extends Error {
  constructor() {
    super("Stopped. Nothing was created.");
  }
}

function answered<T>(value: T | symbol): T {
  if (isCancel(value)) throw new Cancelled();
  return value as T;
}

/**
 * A question of several lines: the first is the question, the others explain it, dimmed. clack's
 * text prompt doesn't put its bar before the later lines, so `bar` adds it.
 */
function lines(message: string, bar: boolean, output: Writable): string {
  const [first, ...rest] = message.split("\n");
  if (!bar) return [first, ...rest.map((line) => styleText("dim", line))].join("\n");
  // Here nothing wraps them either: they are wrapped to fit beside the bar.
  const explained = wrapWords(rest.join("\n"), Math.max(20, columnsOf(output) - 4));
  return [
    first,
    ...(rest.length === 0 ? [] : explained).map(
      (line) => `${styleText("gray", S_BAR)}  ${styleText("dim", line)}`,
    ),
  ].join("\n");
}

/** Questions with clack, read from `input` and drawn on `output`. */
export function clackPrompt(input: Readable, output: Writable): Prompt {
  const streams = { input, output };
  return {
    async text(message, options = {}) {
      const fallback = options.default;
      const value = answered<string>(
        await text({
          ...streams,
          message: lines(message, true, output),
          ...((options.placeholder ?? fallback)
            ? { placeholder: options.placeholder ?? fallback }
            : {}),
          ...(fallback === undefined ? {} : { defaultValue: fallback }),
          validate: (typed) => {
            const answer = (typed ?? "").trim() || (fallback ?? "");
            if (answer === "" && options.check === undefined) return "Type an answer.";
            return options.check?.(answer);
          },
        }),
      );
      return value.trim() || (fallback ?? "");
    },
    async confirm(message, defaultYes) {
      return answered<boolean>(
        await confirm({
          ...streams,
          message: lines(message, false, output),
          initialValue: defaultYes,
        }),
      );
    },
    async select<T>(message: string, options: readonly Option<T>[], initial?: T) {
      // clack's options are typed by whether the value is a primitive; ours always have a label.
      const choices = options.map((option) => ({
        value: option.value,
        label: option.label,
        ...(option.hint === undefined ? {} : { hint: option.hint }),
      })) as Parameters<typeof select<T>>[0]["options"];
      return answered<T>(
        await select<T>({
          ...streams,
          message: lines(message, false, output),
          options: choices,
          ...(initial === undefined ? {} : { initialValue: initial }),
        }),
      );
    },
    async multiselect<T>(message: string, options: readonly Option<T>[], initial?: readonly T[]) {
      // As in select; clack's conditional option type can't be narrowed for a generic T.
      const choices = options.map((option) => ({
        value: option.value,
        label: option.label,
        ...(option.hint === undefined ? {} : { hint: option.hint }),
      })) as unknown as Parameters<typeof multiselect<T>>[0]["options"];
      return answered<T[]>(
        await multiselect<T>({
          ...streams,
          message: lines(message, false, output),
          options: choices,
          required: false,
          ...(initial === undefined ? {} : { initialValues: initial }),
        }),
      );
    },
  };
}
