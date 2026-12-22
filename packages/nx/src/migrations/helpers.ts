/**
 * Building blocks for Launchway's migrations (MIGRATIONS.md). A repository created with
 * Launchway owns the files the preset wrote, and may have changed them, so a migration patches
 * them surgically and never fails on a file it does not recognise: each helper here
 *
 * - is idempotent: running it again changes nothing;
 * - changes only what it was asked to ensure, and leaves the rest of the file as it is;
 * - returns `undefined` when the file is as wanted (before or after its change), or a
 *   **manual step** (a one-line string made by `manualStep()`) when it could not make the
 *   change safely, such as when the place to change is missing or holds another value.
 *
 * A migration collects the manual steps and returns them, which is how Nx migrations report
 * next steps (Nx prints them; `launchway update` repeats them in its summary):
 *
 *   export default function update(tree: Tree): string[] {
 *     return manualSteps(
 *       ensureFile(tree, ".launchway/example.txt", "…\n"),
 *       ensureTableRow(tree, "AGENTS.md", "Commands", "| `pnpm x` | What it does |"),
 *     );
 *   }
 */
import type { Tree } from "@nx/devkit";
import {
  addCatalogEntry,
  hasCatalog,
  readCatalog,
  setCatalogVersion,
  WORKSPACE_FILE,
} from "../shared/catalog.ts";

/** The marker `launchway update` finds manual steps by, in Nx's output. */
export const MANUAL_STEP_PREFIX = "Manual step:";

/** A manual step, on one line, as `launchway update` finds it in Nx's output. */
export function manualStep(text: string): string {
  return `${MANUAL_STEP_PREFIX} ${text.replace(/\s*\n\s*/g, " ").trim()}`;
}

/** The manual steps among helper results, for a migration to return. */
export function manualSteps(...results: readonly (string | undefined)[]): string[] {
  return results.filter((result): result is string => result !== undefined);
}

/**
 * Creates `path` with `content` if it does not exist. An existing file is left as it is: when
 * its content differs, the repository has its own version, and the step asks to merge
 * Launchway's, which `reference` says where to find (a URL or a path in the package).
 */
export function ensureFile(
  tree: Tree,
  path: string,
  content: string,
  options: { readonly reference?: string } = {},
): string | undefined {
  const current = tree.read(path, "utf-8");
  if (current === null) {
    tree.write(path, content);
    return undefined;
  }
  if (current === content) return undefined;
  const where = options.reference === undefined ? "" : ` (${options.reference})`;
  return manualStep(
    `${path} already exists with other content, so it was left as it is: merge Launchway's version${where} into it by hand.`,
  );
}

/**
 * Adds `line` to a text file (such as `.gitignore` or `.github/CODEOWNERS`) if no line equals
 * it, after the line equal to `after` when there is one, else at the end. Creates the file when
 * `create` is set.
 */
export function ensureLine(
  tree: Tree,
  path: string,
  line: string,
  options: { readonly after?: string; readonly create?: boolean } = {},
): string | undefined {
  const current = tree.read(path, "utf-8");
  if (current === null) {
    if (options.create !== true) {
      return manualStep(`${path} is missing: add this line to it, or create it: ${line}`);
    }
    tree.write(path, `${line}\n`);
    return undefined;
  }
  const lines = current.split("\n");
  if (lines.some((existing) => existing.trimEnd() === line.trimEnd())) return undefined;
  const anchor = options.after === undefined ? -1 : lines.indexOf(options.after);
  if (anchor !== -1) {
    lines.splice(anchor + 1, 0, line);
  } else if (lines.at(-1) === "") {
    lines.splice(lines.length - 1, 0, line);
  } else {
    lines.push(line);
  }
  tree.write(path, lines.join("\n"));
  return undefined;
}

/** The cells of a markdown table row, trimmed. `\|` inside a cell does not split it. */
export function tableCells(row: string): string[] {
  const inner = row.trim().replace(/^\|/, "").replace(/\|$/, "");
  return inner.split(/(?<!\\)\|/).map((cell) => cell.trim());
}

const isTableLine = (line: string | undefined) => line?.trimStart().startsWith("|") === true;

/**
 * Adds `row` to the first markdown table under the heading `heading` (its text, any level:
 * "Commands" matches `## Commands`), unless the table has a row with the same first cell: the
 * first cell is the row's identity, so a row the repository has reworded is kept. The row goes
 * after the row whose first cell is `after`, when given and found, else at the end of the table.
 *
 * Returns a manual step, and changes nothing, when the file, the heading or a table under it
 * (before the next heading) is missing, or when the row has another number of cells than the
 * table.
 */
export function ensureTableRow(
  tree: Tree,
  path: string,
  heading: string,
  row: string,
  options: { readonly after?: string } = {},
): string | undefined {
  const add = `add this row to the table under "${heading}" in ${path} by hand: ${row}`;
  const text = tree.read(path, "utf-8");
  if (text === null) return manualStep(`${path} is missing, so the update could not ${add}`);
  const lines = text.split("\n");
  const headingLine = lines.findIndex((line) => {
    const match = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    return match !== null && match[2] === heading;
  });
  if (headingLine === -1) {
    return manualStep(`${path} has no heading "${heading}", so the update could not ${add}`);
  }
  let header = -1;
  for (let index = headingLine + 1; index < lines.length; index++) {
    const line = lines[index] as string;
    if (/^#{1,6}\s/.test(line)) break;
    if (isTableLine(line) && /^\s*\|?[\s:|-]+\|?\s*$/.test(lines[index + 1] ?? "x")) {
      header = index;
      break;
    }
  }
  if (header === -1) {
    return manualStep(`${path} has no table under "${heading}", so the update could not ${add}`);
  }
  let last = header + 1;
  while (isTableLine(lines[last + 1])) last++;

  const cells = tableCells(row);
  const columns = tableCells(lines[header] as string).length;
  if (cells.length !== columns) {
    return manualStep(
      `The table under "${heading}" in ${path} has ${columns} columns, not ${cells.length}, so the update could not ${add}`,
    );
  }
  const key = cells[0];
  const body = lines.slice(header + 2, last + 1);
  if (body.some((line) => tableCells(line)[0] === key)) return undefined;

  const afterIndex =
    options.after === undefined
      ? -1
      : body.findIndex((line) => tableCells(line)[0] === options.after);
  const at = afterIndex === -1 ? last + 1 : header + 2 + afterIndex + 1;
  lines.splice(at, 0, row);
  tree.write(path, lines.join("\n"));
  return undefined;
}

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

function isObject(value: unknown): value is Record<string, JsonValue> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Sets the value at `jsonPath` (a list of keys, so keys may hold dots) in a JSON file, creating
 * the objects on the way. A value already there is kept unless `replace` is set: when it
 * differs, the step says what Launchway expects. Comments in the file are not kept (use it on
 * plain JSON files); `launchway update` formats the files afterwards.
 */
export function ensureJsonValue(
  tree: Tree,
  path: string,
  jsonPath: readonly string[],
  value: JsonValue,
  options: { readonly replace?: boolean } = {},
): string | undefined {
  const where = `${jsonPath.join(".")} in ${path}`;
  const text = tree.read(path, "utf-8");
  if (text === null) {
    return manualStep(`${path} is missing: set ${where} to ${JSON.stringify(value)}.`);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return manualStep(
      `${path} is not plain JSON, so the update could not set ${where}: set it to ${JSON.stringify(value)} by hand.`,
    );
  }
  if (!isObject(json) || jsonPath.length === 0) {
    return manualStep(`Set ${where} to ${JSON.stringify(value)} by hand.`);
  }
  let parent: Record<string, JsonValue> = json;
  for (const [index, segment] of jsonPath.slice(0, -1).entries()) {
    const next = parent[segment];
    if (next === undefined) {
      parent[segment] = {};
    } else if (!isObject(next)) {
      return manualStep(
        `${jsonPath.slice(0, index + 1).join(".")} in ${path} is not an object, so the update could not set ${where} to ${JSON.stringify(value)}: change it by hand.`,
      );
    }
    parent = parent[segment] as Record<string, JsonValue>;
  }
  const last = jsonPath.at(-1) as string;
  const current = parent[last];
  if (sameJson(current, value)) return undefined;
  if (current !== undefined && options.replace !== true) {
    return manualStep(
      `${where} is ${JSON.stringify(current)}; Launchway now expects ${JSON.stringify(value)}. It was left as it is: change it if nothing in this repository needs the old value.`,
    );
  }
  parent[last] = value;
  tree.write(path, `${JSON.stringify(json, null, 2)}\n`);
  return undefined;
}

/**
 * Adds `name: version` to the catalog of pnpm-workspace.yaml, in alphabetical place, with
 * `comment` lines above it. An entry that exists keeps its version unless `replace` is set:
 * when it differs, the step says which version Launchway is tested with. A new or changed
 * entry is installed by Nx: after the migrations, `nx migrate --run-migrations` runs
 * `pnpm install` again when they changed the dependencies or the catalog.
 */
export function ensureCatalogEntry(
  tree: Tree,
  name: string,
  version: string,
  options: { readonly comment?: readonly string[]; readonly replace?: boolean } = {},
): string | undefined {
  const text = tree.read(WORKSPACE_FILE, "utf-8");
  if (text === null || !hasCatalog(text)) {
    return manualStep(
      `${WORKSPACE_FILE} has no catalog: add "${name}": ${version} under catalog:, then run pnpm install.`,
    );
  }
  const current = readCatalog(text).get(name);
  if (current === version) return undefined;
  if (current === undefined) {
    tree.write(WORKSPACE_FILE, addCatalogEntry(text, name, version, options.comment));
    return undefined;
  }
  if (options.replace !== true) {
    return manualStep(
      `The catalog in ${WORKSPACE_FILE} has ${name} ${current}; Launchway is tested with ${version}. It was left as it is: raise it if nothing holds it back, then run pnpm install.`,
    );
  }
  tree.write(WORKSPACE_FILE, setCatalogVersion(text, name, version));
  return undefined;
}
