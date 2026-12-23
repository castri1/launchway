/**
 * What create-launchway shows the person, apart from the questions (`prompt.ts`): messages,
 * boxes, progress. On a terminal it is drawn with @clack/prompts (`clackUi`); without one
 * (agents, CI, pipes) the same messages are plain lines (`plainUi`), so logs stay readable.
 * Colors follow `node:util`'s `styleText`, which leaves them out for `NO_COLOR`, `TERM=dumb`
 * and anything that isn't a terminal; clack's symbols fall back to ASCII where unicode isn't
 * supported.
 */
import type { Writable } from "node:stream";
import { styleText } from "node:util";
import {
  cancel,
  intro,
  log,
  note,
  outro,
  S_BAR,
  S_STEP_ERROR,
  S_STEP_SUBMIT,
  S_WARN,
  unicode,
  unicodeOr,
} from "@clack/prompts";

/** A step that takes a while: a spinner on a terminal, a line before and after without one. */
export interface Progress {
  /** Replaces the message while it runs. */
  update(message: string): void;
  /** Finished; `message` says how it went. */
  done(message: string): void;
  /** Finished, with something to look at. */
  warn(message: string): void;
  /** Failed; `message` says what failed. */
  fail(message: string): void;
}

export interface Ui {
  /** Whether this is the terminal UI (clack). */
  readonly terminal: boolean;
  /** Whether `--verbose` was given: `detail` prints only then. */
  readonly verbose: boolean;
  intro(title: string): void;
  /** The end of the frame; `after` lines follow it unframed, so they can be copied. */
  outro(message: string, after?: readonly string[]): void;
  /** The end of the frame when stopping early (Ctrl+C, declined, failed). */
  stop(message: string): void;
  info(message: string): void;
  step(message: string): void;
  success(message: string): void;
  warn(message: string): void;
  /** An error, on the error stream. */
  error(message: string): void;
  /** A box of lines with a title. */
  note(lines: readonly string[], title: string): void;
  /** Only with --verbose: raw messages and other details. */
  detail(message: string): void;
  /** Starts a step that takes a while; `timer` shows the seconds it has taken. */
  progress(message: string, options?: { timer?: boolean }): Progress;
}

/** `→`, or `->` where unicode isn't supported. */
export const ARROW = unicodeOr("→", "->");
/** `·`, or `-` where unicode isn't supported. */
export const DOT = unicodeOr("·", "-");

export const dim = (text: string) => styleText("dim", text);
export const bold = (text: string) => styleText("bold", text);

/** Seconds as `12s` or `3m 05s`. */
export function duration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

/**
 * `text` in lines of at most `width` characters, broken at spaces (a longer word stays whole).
 * Lines already in `text` are kept, and a line's indentation is repeated on the lines it wraps to.
 */
export function wrapWords(text: string, width: number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split("\n")) {
    if (paragraph.length <= width) {
      lines.push(paragraph);
      continue;
    }
    const indent = /^ */.exec(paragraph)?.[0] ?? "";
    const room = Math.max(1, width - indent.length);
    let line = "";
    // Split at single spaces: a run of spaces (a table's columns) stays as it was.
    for (const word of paragraph.slice(indent.length).split(" ")) {
      if (line !== "" && line.length + 1 + word.length > room) {
        lines.push(`${indent}${line}`.trimEnd());
        line = word;
      } else {
        line = line === "" ? word : `${line} ${word}`;
      }
    }
    lines.push(`${indent}${line}`.trimEnd());
  }
  return lines;
}

/** The terminal's width, or 80 when it doesn't say. */
export const columnsOf = (stream: Writable) => (stream as { columns?: number }).columns ?? 80;

const writeLine = (stream: Writable, text: string) => stream.write(`${text}\n`);

/** The width plain output is wrapped to: logs are often read on a terminal of 80 columns. */
const PLAIN_WIDTH = 80;

/**
 * Plain lines, for runs without a terminal. Errors go to `err`, prefixed like every error. A
 * box's lines are indented by two and wrapped to fit 80 columns, keeping their indentation.
 */
export function plainUi(out: Writable, err: Writable, verbose: boolean): Ui {
  const indent = (lines: readonly string[]) =>
    lines.flatMap((line) => wrapWords(line, PLAIN_WIDTH - 2)).map((line) => `  ${line}`.trimEnd());
  return {
    terminal: false,
    verbose,
    intro() {},
    outro(message, after = []) {
      writeLine(out, "");
      writeLine(out, message);
      for (const line of after) writeLine(out, line);
    },
    stop(message) {
      writeLine(out, message);
    },
    info: (message) => writeLine(out, message),
    step: (message) => writeLine(out, message),
    success: (message) => writeLine(out, message),
    warn: (message) => writeLine(out, `Warning: ${message}`),
    error: (message) => writeLine(err, `create-launchway: ${message}`),
    note(lines, title) {
      writeLine(out, "");
      writeLine(out, title);
      for (const line of indent(lines)) writeLine(out, line);
    },
    detail(message) {
      if (verbose) for (const line of message.split("\n")) writeLine(out, `  ${line}`);
    },
    progress(message) {
      writeLine(out, `${message}…`);
      return {
        update() {},
        done: (text) => writeLine(out, `  ${text}`),
        warn: (text) => writeLine(out, `  Warning: ${text}`),
        fail: (text) => writeLine(out, `  ${text}`),
      };
    },
  };
}

const FRAMES = unicode ? ["◒", "◐", "◓", "◑"] : ["•", "o", "O", "0"];

/**
 * A spinner in clack's style that leaves the keyboard alone. (clack's own `spinner()` puts
 * stdin in raw mode, where Ctrl+C exits with code 0 and doesn't reach the programs it waits for;
 * here Ctrl+C stops create-launchway and them together, as in any command.) `animate` is false
 * when `out` is not a terminal: then only the result is written.
 */
function spinner(out: Writable, message: string, timer: boolean, animate: boolean): Progress {
  const started = performance.now();
  let text = message;
  let frame = 0;
  const time = () => (timer ? ` [${duration(performance.now() - started)}]` : "");
  const columns = () => columnsOf(out);
  const draw = () => {
    // One line, cut to fit, so "\r" can redraw it.
    const elapsed = time();
    const room = Math.max(10, columns() - 4 - elapsed.length);
    const shown = text.length > room ? `${text.slice(0, room - 1)}…` : text;
    out.write(`\r\x1b[2K${styleText("magenta", FRAMES[frame] as string)}  ${shown}${dim(elapsed)}`);
    frame = (frame + 1) % FRAMES.length;
  };
  let interval: NodeJS.Timeout | undefined;
  if (animate) {
    out.write(`${styleText("gray", S_BAR)}\n`);
    draw();
    interval = setInterval(draw, unicode ? 80 : 120);
  }
  const end = (symbol: string, result: string) => {
    if (interval !== undefined) clearInterval(interval);
    if (animate) out.write("\r\x1b[2K");
    else out.write(`${styleText("gray", S_BAR)}\n`);
    const elapsed = time();
    const lines = wrapWords(`${result}${elapsed}`, Math.max(20, columns() - 4));
    lines.forEach((line, i) => {
      // The time, at the end of the last line, is dimmed.
      const shown =
        elapsed !== "" && i === lines.length - 1 && line.endsWith(elapsed)
          ? `${line.slice(0, -elapsed.length)}${dim(elapsed)}`
          : line;
      out.write(`${i === 0 ? symbol : styleText("gray", S_BAR)}  ${shown}\n`);
    });
  };
  return {
    update(next) {
      text = next;
    },
    done: (result) => end(styleText("green", S_STEP_SUBMIT), result),
    warn: (result) => end(styleText("yellow", S_WARN), result),
    fail: (result) => end(styleText("red", S_STEP_ERROR), result),
  };
}

/** The terminal UI: clack's frame, messages and boxes on `out`; errors on `err`. */
export function clackUi(out: Writable, err: Writable, verbose: boolean): Ui {
  const options = { output: out };
  const animate = (out as { isTTY?: boolean }).isTTY === true;
  // clack's messages and its frame's last line don't wrap: a long line would wrap at the
  // terminal's edge, without the guide bar. They are wrapped here to fit beside it ("│  ").
  const fit = (message: string, stream: Writable = out) =>
    wrapWords(message, Math.max(20, columnsOf(stream) - 4)).join("\n");
  // The end lines ("└  …") have no bar after the first line: the rest are indented to match.
  const end = (message: string) => fit(message).split("\n").join("\n   ");
  return {
    terminal: true,
    verbose,
    intro: (title) => intro(title, options),
    outro(message, after = []) {
      outro(end(message), options);
      for (const line of after) writeLine(out, line);
    },
    stop: (message) => cancel(end(message), options),
    info: (message) => log.info(fit(message), options),
    step: (message) => log.step(fit(message), options),
    success: (message) => log.success(fit(message), options),
    warn: (message) => log.warn(fit(message), options),
    error: (message) => log.error(fit(message, err), { output: err }),
    // A box's lines fit in the terminal's width less the bar, the borders and the padding;
    // wrapped here, a line keeps its indentation (clack would start it at the border).
    note: (lines, title) =>
      note(
        lines.flatMap((line) => wrapWords(line, Math.max(20, columnsOf(out) - 6))).join("\n"),
        title,
        options,
      ),
    detail(message) {
      if (verbose) log.message(dim(fit(message)), options);
    },
    progress: (message, { timer = false } = {}) => spinner(out, message, timer, animate),
  };
}
