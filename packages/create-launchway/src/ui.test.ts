import { Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import type { LaunchwayAnswers } from "@launchway/config";
import { describe, expect, it } from "vitest";
import { costLines, summaryLines } from "./summary.ts";
import { clackUi, plainUi } from "./ui.ts";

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

describe("the summary and costs boxes in both renderers", () => {
  const names = ["a", "b", "c", "d", "e", "f", "g", "h"].map((letter) => `${letter.repeat(19)}x`);
  const answers: LaunchwayAnswers = {
    name: "acme-platform",
    region: "us-east-1",
    github: { owner: "acme", repo: "acme-platform" },
    devops: { account: "123456789012", alertEmail: "aws-devops-alerts@example.net" },
    environments: names.map((name, i) => ({
      name,
      account: `20000000000${i}`,
      alertEmail: `aws-${name}@example.net`,
      ...(i === 3 ? { approvalBefore: true } : {}),
      ...(i === 7 ? { production: true } : {}),
    })),
    codeowners: ["@acme/platform"],
  };
  const profiles = Object.fromEntries(names.map((name) => [name, `${name}-admin`]));
  const lines = [
    ...summaryLines(answers, profiles, "/work/acme-platform", "/work"),
    ...costLines(answers),
  ];

  it("keeps every line within the box, each wrapped row going on under its own columns", () => {
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(72);
    const row = lines.findIndex((line) => line.startsWith(`${names[3]}  `));
    expect(lines[row]).toBe(`${names[3]}  ${names[3]}-admin  200000000003`);
    // Indented under the second column, past the name: the row's own continuation.
    expect(lines[row + 1]).toBe(`${" ".repeat(22)}$50/month  aws-${names[3]}@example.net`);
    expect(lines[row + 2]).toBe(`${" ".repeat(22)}needs approval to deploy`);
    // The costs box puts a long list of accounts on lines of its own, the items under it.
    const billed = lines.indexOf("Billed only by use (nothing while nothing runs):");
    expect(lines[billed + 1]).toBe("  devops");
    expect(lines[billed + 2]).toMatch(/^ {6}Pipelines \(CodePipeline\)/);
    expect(lines).toContain(`  ${names[0]}, ${names[1]}, ${names[2]},`);
    expect(lines.some((line) => line.startsWith(`      Lambda`))).toBe(true);
  });

  it("fits 80 columns in both, with the approval marker never split", () => {
    const plain = screen(80);
    plainUi(plain.stream, screen(80).stream, false).note(lines, "Summary");
    const clack = screen(80);
    clackUi(clack.stream, screen(80).stream, false).note(lines, "Summary");
    for (const out of [plain, clack]) {
      const shown = out.lines();
      for (const line of shown) expect(line.length).toBeLessThanOrEqual(80);
      // Twice: the fourth environment and production, each whole on one line.
      expect(shown.filter((line) => line.includes("needs approval to deploy"))).toHaveLength(2);
      expect(shown.join("\n")).not.toMatch(/needs approval to\s*[│|]?\s*\n/);
      expect(
        shown.some((line) => line.includes(`${" ".repeat(22)}$50/month  aws-${names[3]}@`)),
      ).toBe(true);
    }
  });
});
