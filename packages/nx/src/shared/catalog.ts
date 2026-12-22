/**
 * The default catalog of pnpm-workspace.yaml (`catalog:`, one `name: version` per line), read
 * and changed line by line so that comments, order and quoting stay as they are. Only the
 * shape pnpm-workspace.yaml has in a Launchway repository is understood: a top-level
 * `catalog:` key whose entries are indented by two spaces. Named catalogs (`catalogs:`) are
 * not.
 */

export const WORKSPACE_FILE = "pnpm-workspace.yaml";

export interface CatalogEntry {
  readonly name: string;
  readonly version: string;
  /** The entry's line, counted from 0. */
  readonly line: number;
}

/** Where the catalog is: its `catalog:` line and the lines of its entries. */
interface CatalogBlock {
  readonly header: number;
  readonly entries: CatalogEntry[];
  /** The last line that belongs to the block (an entry or a comment inside it). */
  readonly last: number;
}

const ENTRY = /^ {2}("([^"]+)"|'([^']+)'|([^\s"':#][^:]*?)):\s*(.*?)\s*(#.*)?$/;

function unquote(value: string): string {
  return value.replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");
}

function findBlock(lines: readonly string[]): CatalogBlock | undefined {
  const header = lines.findIndex((line) => /^catalog:\s*(#.*)?$/.test(line));
  if (header === -1) return undefined;
  const entries: CatalogEntry[] = [];
  let last = header;
  for (let index = header + 1; index < lines.length; index++) {
    const line = lines[index] as string;
    if (line.trim() === "") continue;
    if (!line.startsWith(" ")) break;
    last = index;
    if (line.trimStart().startsWith("#")) continue;
    const match = ENTRY.exec(line);
    if (match) {
      const name = (match[2] ?? match[3] ?? match[4] ?? "").trim();
      entries.push({ name, version: unquote(match[5] ?? ""), line: index });
    }
  }
  return { header, entries, last };
}

/** The entries of the default catalog, by name. Empty when there is no `catalog:`. */
export function readCatalog(yaml: string): Map<string, string> {
  const block = findBlock(yaml.split("\n"));
  return new Map((block?.entries ?? []).map((entry) => [entry.name, entry.version]));
}

/** Whether the file has a default catalog (`catalog:` at the top level). */
export function hasCatalog(yaml: string): boolean {
  return findBlock(yaml.split("\n")) !== undefined;
}

/** How a package name is written as a key: quoted when YAML needs it (`@scope/name`). */
function key(name: string): string {
  return /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/.test(name) ? name : `"${name}"`;
}

/**
 * Sets the version of an entry that exists, keeping its quoting and any comment after it.
 * Returns the file unchanged when the entry is missing.
 */
export function setCatalogVersion(yaml: string, name: string, version: string): string {
  const lines = yaml.split("\n");
  const entry = findBlock(lines)?.entries.find((candidate) => candidate.name === name);
  if (entry === undefined) return yaml;
  const line = lines[entry.line] as string;
  const match = /^( {2}(?:"[^"]+"|'[^']+'|[^:]+):\s*)(\S+?)(\s*#.*)?$/.exec(line);
  if (match === null) return yaml;
  lines[entry.line] = `${match[1]}${version}${match[3] ?? ""}`;
  return lines.join("\n");
}

/**
 * Adds an entry to the catalog, before the first entry whose name sorts after it (and before
 * the comment lines just above that entry, which belong to it), or after the last entry.
 * `comment` lines go above the new entry. Returns the file unchanged when the entry exists or
 * there is no catalog.
 */
export function addCatalogEntry(
  yaml: string,
  name: string,
  version: string,
  comment: readonly string[] = [],
): string {
  const lines = yaml.split("\n");
  const block = findBlock(lines);
  if (block === undefined || block.entries.some((entry) => entry.name === name)) return yaml;
  const added = [...comment.map((text) => `  # ${text}`), `  ${key(name)}: ${version}`];
  const next = block.entries.find((entry) => compareNames(entry.name, name) > 0);
  let at: number;
  if (next === undefined) {
    at = block.last + 1;
  } else {
    at = next.line;
    while (at - 1 > block.header && (lines[at - 1] as string).trimStart().startsWith("#")) at--;
  }
  lines.splice(at, 0, ...added);
  return lines.join("\n");
}

/** Alphabetical, by code unit: `@scope/…` names sort before unscoped ones. */
function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
