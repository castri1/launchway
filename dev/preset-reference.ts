/**
 * The last step of @launchway/nx's `build` target: stores Launchway's design and decision
 * records, as new repositories get them in `docs/launchway/` (`fromDocs()` in
 * packages/nx/src/preset/docs.ts), beside the compiled preset, as `dist/preset/reference.json`.
 * The published package can't read this repository's `docs/`; the preset run from source here
 * reads it directly. Every other file of a new repository is in packages/nx/src/preset/files/,
 * which dev/copy-assets.ts copies; this script reads nothing else outside packages/nx.
 *
 *   node ../../dev/preset-reference.ts      (from packages/nx)
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DOCS_JSON, docsReader, fromDocs } from "../packages/nx/src/preset/docs.ts";

const ROOT = path.resolve(import.meta.dirname, "..");

export function writeReference(outDir: string): string {
  const files = fromDocs(docsReader(ROOT));
  mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, DOCS_JSON);
  writeFileSync(file, `${JSON.stringify({ files })}\n`);
  return file;
}

if (import.meta.main) {
  const file = writeReference(path.join(ROOT, "packages/nx/dist/preset"));
  console.log(`preset-reference: wrote ${path.relative(ROOT, file)}.`);
}
