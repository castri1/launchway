/**
 * Launchway's design and decision records, which every new repository gets in `docs/launchway/`
 * to read. They are the one part of a new repository not kept in `files/` (templates.ts): they
 * come from Launchway's `docs/` (`docs/design.md`, `docs/decisions/0002-…` onwards), unchanged.
 * `docs/design.md` is written for any Launchway repository, so it needs no edits; nothing else
 * in `docs/` (Launchway's history, for one) is copied.
 *
 * Run from source in Launchway's repository, the preset reads `docs/` directly. The published
 * package can't, so its build (dev/preset-reference.ts) calls `fromDocs()` once and stores the
 * result beside the compiled preset, in `reference.json`; `loadDocs()` reads whichever applies.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/** Reads Launchway's `docs/` folder: a file's text, or a folder's file names. */
export interface DocsReader {
  read(file: string): string;
  list(folder: string): string[];
}

/**
 * Launchway's decision records that new repositories get (in docs/launchway/decisions/): every
 * one but 0001, which a new repository has as its own first record.
 */
export function launchwayDecisions(reader: DocsReader): string[] {
  return reader
    .list("docs/decisions")
    .filter((file) => /^\d{4}-.+\.md$/.test(file) && !file.startsWith("0001-"))
    .sort();
}

/** docs/launchway/decisions/README.md: the list of Launchway's records copied with it. */
function launchwayDecisionsIndex(records: { file: string; text: string }[]): string {
  const rows = records.map(({ file, text }) => {
    const title = /^# \d{4}\. (.+)$/m.exec(text)?.[1] ?? file;
    const status = /^- Status: (.+)$/m.exec(text)?.[1] ?? "";
    return `| [${file.slice(0, 4)}](${file}) | ${title} | ${status} |`;
  });
  return [
    "# Launchway's decision records",
    "",
    "The decisions behind Launchway, copied from its repository with the version this repository",
    "was created with. They explain why the patterns, the account setup, the pipelines and the",
    "checks work the way they do. Read them; don't edit them here: this repository's own decisions",
    "go in [`../../decisions/`](../../decisions/README.md).",
    "",
    "| Number | Title | Status |",
    "|---|---|---|",
    ...rows,
    "",
  ].join("\n");
}

/** Every file a new repository gets from Launchway's `docs/`, by its path there. */
export function fromDocs(reader: DocsReader): Record<string, string> {
  const files: Record<string, string> = {};
  files["docs/launchway/design.md"] = reader.read("docs/design.md");
  const records = launchwayDecisions(reader).map((file) => ({
    file,
    text: reader.read(`docs/decisions/${file}`),
  }));
  for (const { file, text } of records) files[`docs/launchway/decisions/${file}`] = text;
  files["docs/launchway/decisions/README.md"] = launchwayDecisionsIndex(records);
  return files;
}

/** Reads the `docs/` folder of Launchway's repository at `root`. */
export function docsReader(root: string): DocsReader {
  return {
    read: (file) => readFileSync(path.join(root, file), "utf8"),
    list: (folder) => readdirSync(path.join(root, folder)),
  };
}

/**
 * The file the build writes beside the compiled preset (dev/preset-reference.ts), as
 * `{ "files": { <path>: <text> } }`. Its name is older than this module: dev/check-packages.ts
 * expects it in the tarball.
 */
export const DOCS_JSON = "reference.json";

/**
 * Launchway's documents: from `docs/` when the preset runs from source in Launchway's
 * repository, from `reference.json` when it runs compiled, from an installed package.
 */
export function loadDocs(): Record<string, string> {
  if (import.meta.url.endsWith(".ts")) {
    // packages/nx/src/preset/ in Launchway's repository.
    return fromDocs(docsReader(path.resolve(import.meta.dirname, "../../../..")));
  }
  const compiled = path.join(import.meta.dirname, DOCS_JSON);
  if (!existsSync(compiled)) {
    throw new Error(
      `@launchway/nx has no ${DOCS_JSON} beside its compiled preset (${compiled}): the package was built without dev/preset-reference.ts.`,
    );
  }
  return (JSON.parse(readFileSync(compiled, "utf8")) as { files: Record<string, string> }).files;
}
