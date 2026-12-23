import { Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { describe, expect, it } from "vitest";
import { clackUi } from "./ui.ts";

/** A terminal of `columns` columns that keeps what is written to it. */
function screen(columns: number) {
  const chunks: string[] = [];
  const stream = Object.assign(
    new Writable({
      write(chunk, _encoding, done) {
        chunks.push(String(chunk));
        done();
      },
    }),
    { columns },
  );
  return { stream, lines: () => stripVTControlCharacters(chunks.join("")).split("\n") };
}

const LONG =
  "Signed in: acme-devops → 111111111111, acme-staging → 222222222222, acme-prod → 333333333333";

describe("clackUi", () => {
  it("wraps messages to the terminal's width, each wrapped line behind the guide bar", () => {
    const out = screen(50);
    const ui = clackUi(out.stream, screen(50).stream, false);
    ui.success(LONG);
    ui.warn("The AWS sign-in has expired for acme-devops (devops). To sign in again, run:");
    ui.outro(
      "Dry run finished: nothing was written. --verbose also shows the files and the preset's answers.",
    );
    const lines = out.lines().filter((line) => line !== "");
    for (const line of lines) expect(line.length).toBeLessThan(50);
    expect(lines.slice(1, 4)).toEqual([
      "◆  Signed in: acme-devops → 111111111111,",
      "│  acme-staging → 222222222222, acme-prod →",
      "│  333333333333",
    ]);
    // After the end of the frame there is no bar: the rest is indented under the text.
    expect(lines.slice(-3)).toEqual([
      "└  Dry run finished: nothing was written.",
      "   --verbose also shows the files and the",
      "   preset's answers.",
    ]);
  });

  it("wraps a box's lines inside its borders and keeps their indentation", () => {
    const out = screen(40);
    clackUi(out.stream, screen(40).stream, false).note(
      [
        "In ./acme-platform, create-launchway would:",
        "  1. create the folder and its git repository",
      ],
      "What it would do",
    );
    const lines = out.lines().filter((line) => line !== "");
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(40);
    expect(lines).toContain("│    1. create the folder and its git  │");
    expect(lines).toContain("│    repository                        │");
  });

  it("shows details only with --verbose", () => {
    const quiet = screen(80);
    clackUi(quiet.stream, screen(80).stream, false).detail("aws sts get-caller-identity: expired");
    expect(quiet.lines().join("\n")).not.toContain("expired");
    const verbose = screen(80);
    clackUi(verbose.stream, screen(80).stream, true).detail("aws sts get-caller-identity: expired");
    expect(verbose.lines().join("\n")).toContain("│  aws sts get-caller-identity: expired");
  });
});
