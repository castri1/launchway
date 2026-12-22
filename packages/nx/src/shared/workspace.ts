/**
 * Reads and updates the repository files that every generator shares: the list of domains, the
 * Nx project names, the uv workspace (`pyproject.toml`), the root `tsconfig.json` references,
 * `.github/CODEOWNERS` and a domain's `AGENTS.md`. Everything goes through the Nx `Tree`, so
 * `--dry-run` shows the changes without writing them and unit tests run in memory.
 */
import { type Tree, updateJson, visitNotIgnoredFiles } from "@nx/devkit";

/** Folders that hold Nx projects (pnpm-workspace.yaml and the uv workspace). */
const PROJECT_FOLDERS = ["domains", "libs", "packages", "platform", "sites", "tools"];
export const PYPROJECT = "pyproject.toml";
export const CODEOWNERS = ".github/CODEOWNERS";
const ROOT_TSCONFIG = "tsconfig.json";

/** The domains: the folders in `domains/`, sorted. */
export function listDomains(tree: Tree): string[] {
  return listFolders(tree, "domains");
}

/** The sub-folders of a folder, sorted. */
export function listFolders(tree: Tree, folder: string): string[] {
  if (!tree.exists(folder)) return [];
  return tree
    .children(folder)
    .filter((name) => !tree.isFile(`${folder}/${name}`))
    .sort();
}

/** Fails with the list of domains when `domain` doesn't exist. */
export function requireDomain(tree: Tree, domain: string): void {
  if (tree.exists(`domains/${domain}`)) return;
  const domains = listDomains(tree);
  throw new Error(
    `Unknown domain "${domain}": there is no domains/${domain}. ${
      domains.length > 0 ? `Existing domains: ${domains.join(", ")}. ` : ""
    }Create it with \`pnpm new domain ${domain}\`.`,
  );
}

/**
 * Every Nx project name in the repository, with its folder, read as Nx reads it: `name` in
 * project.json, then `nx.name` in package.json, then the package name.
 */
export function nxProjects(tree: Tree): Map<string, string> {
  const found = new Map<string, string>();
  for (const top of PROJECT_FOLDERS) {
    if (!tree.exists(top)) continue;
    visitNotIgnoredFiles(tree, top, (file) => {
      if (file.includes("/node_modules/")) return;
      const name = file.endsWith("/project.json")
        ? stringAt(readJsonOrUndefined(tree, file), ["name"])
        : file.endsWith("/package.json")
          ? (stringAt(readJsonOrUndefined(tree, file), ["nx", "name"]) ??
            stringAt(readJsonOrUndefined(tree, file), ["name"]))
          : undefined;
      if (name === undefined) return;
      const folder = file.slice(0, file.lastIndexOf("/"));
      // A project.json name wins over its package.json in the same folder.
      if (file.endsWith("/project.json") || !found.has(name)) found.set(name, folder);
    });
  }
  return found;
}

/** Fails when an Nx project already uses one of these names. */
export function requireFreeProjectNames(tree: Tree, names: string[], hint: string): void {
  const projects = nxProjects(tree);
  for (const name of names) {
    const folder = projects.get(name);
    if (folder !== undefined) {
      throw new Error(
        `The Nx project name "${name}" is already taken by ${folder}. Nx project names are unique across the whole repository (they also name the pipelines). ${hint}`,
      );
    }
  }
}

function readJsonOrUndefined(tree: Tree, file: string): unknown {
  try {
    return JSON.parse(tree.read(file, "utf-8") ?? "null");
  } catch {
    return undefined;
  }
}

function stringAt(value: unknown, keys: string[]): string | undefined {
  let current = value;
  for (const key of keys) {
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return typeof current === "string" ? current : undefined;
}

/** The members of the uv workspace, as listed in the root pyproject.toml. */
export function uvMembers(tree: Tree): string[] {
  const block = membersBlock(readText(tree, PYPROJECT));
  return [...block.body.matchAll(/"([^"]+)"/g)].map((match) => match[1] as string);
}

/**
 * Adds a folder to the uv workspace's `members`, by name: uv rejects a glob that matches a
 * folder without pyproject.toml (design.md section 4).
 */
export function addUvMember(tree: Tree, folder: string): void {
  const text = readText(tree, PYPROJECT);
  const block = membersBlock(text);
  if (uvMembers(tree).includes(folder)) return;
  const body = block.body.replace(/\s*$/, "");
  const separator = body.trim() === "" || body.trimEnd().endsWith(",") ? "" : ",";
  const updated = `${body}${separator}\n  "${folder}",\n`;
  tree.write(PYPROJECT, text.slice(0, block.start) + updated + text.slice(block.end));
}

/** The Python package names of the uv workspace members (`[project] name`). */
export function uvPackageNames(tree: Tree): Map<string, string> {
  const names = new Map<string, string>();
  for (const member of uvMembers(tree)) {
    const text = tree.read(`${member}/pyproject.toml`, "utf-8");
    const name = text ? /^name\s*=\s*"([^"]+)"/m.exec(text)?.[1] : undefined;
    if (name !== undefined) names.set(name, member);
  }
  return names;
}

/** Ruff's `known-first-party` in the root pyproject.toml gets the domain's modules (`<d>_*`). */
export function addFirstPartyModules(tree: Tree, pattern: string): void {
  const text = readText(tree, PYPROJECT);
  const match = /^known-first-party\s*=\s*\[([^\]]*)\]/m.exec(text);
  if (match === null) return;
  const entries = [...(match[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1] as string);
  if (entries.includes(pattern)) return;
  const list = [...entries, pattern].map((entry) => `"${entry}"`).join(", ");
  tree.write(
    PYPROJECT,
    text.slice(0, match.index) +
      `known-first-party = [${list}]` +
      text.slice(match.index + match[0].length),
  );
}

function membersBlock(text: string): { start: number; end: number; body: string } {
  const section = text.indexOf("[tool.uv.workspace]");
  const open = section === -1 ? -1 : text.indexOf("members = [", section);
  if (open === -1) {
    throw new Error(
      `${PYPROJECT} has no [tool.uv.workspace] members list; the generators add Python projects to it.`,
    );
  }
  const start = open + "members = [".length;
  const end = text.indexOf("]", start);
  return { start, end, body: text.slice(start, end) };
}

/** Adds a project to the root tsconfig.json references (the TypeScript build graph). */
export function addRootTsReference(tree: Tree, folder: string): void {
  updateJson(tree, ROOT_TSCONFIG, (json: { references?: { path: string }[] }) => {
    const references = json.references ?? [];
    const path = `./${folder}`;
    if (!references.some((reference) => reference.path === path)) references.push({ path });
    return { ...json, references };
  });
}

/**
 * The owners of the `/platform/` rule in CODEOWNERS: the default owners of a new domain, until
 * its team exists.
 */
export function platformOwners(tree: Tree): string[] {
  const text = tree.read(CODEOWNERS, "utf-8") ?? "";
  const line = text.split("\n").find((l) => /^\/platform\/\s/.test(l));
  return line ? line.trim().split(/\s+/).slice(1) : [];
}

const DOMAINS_HEADER = "# Domains: one line per domain";
const DOMAINS_COMMENT = [
  `${DOMAINS_HEADER}, added by \`pnpm new domain\`. Replace the owner with the`,
  "# domain's team once it exists. Kept above the IAM, WAF and network rules below, which win.",
];
const OVERRIDES_HEADER = "# Anything named like IAM, WAF or network";

/**
 * Adds `/domains/<domain>/  <owners>` to CODEOWNERS, in a "Domains" section placed before the
 * IAM, WAF and network rules: the last matching rule wins, and those must keep winning.
 */
export function addDomainOwners(tree: Tree, domain: string, owners: string[]): void {
  if (!tree.exists(CODEOWNERS)) return;
  const lines = (tree.read(CODEOWNERS, "utf-8") ?? "").split("\n");
  const rule = `/domains/${domain}/`;
  if (lines.some((line) => line.split(/\s+/)[0] === rule)) return;
  const entry = `${rule.padEnd(35)} ${owners.join(" ")}`;

  const header = lines.findIndex((line) => line.startsWith(DOMAINS_HEADER));
  if (header !== -1) {
    let last = header;
    while (last + 1 < lines.length && (lines[last + 1] ?? "").trim() !== "") last++;
    lines.splice(last + 1, 0, entry);
  } else {
    const overrides = lines.findIndex((line) => line.startsWith(OVERRIDES_HEADER));
    const section = [...DOMAINS_COMMENT, entry, ""];
    if (overrides === -1) {
      if ((lines.at(-1) ?? "") === "") lines.pop();
      lines.push("", ...section);
    } else {
      lines.splice(overrides, 0, ...section);
    }
  }
  tree.write(CODEOWNERS, lines.join("\n"));
}

/**
 * Adds a row to the "| Project | What it does |" table of a domain's AGENTS.md, so agents find
 * the new project. Does nothing if the file has no such table.
 */
export function addProjectToDomainGuide(tree: Tree, domain: string, row: string): void {
  const file = `domains/${domain}/AGENTS.md`;
  const text = tree.read(file, "utf-8");
  if (text === null) return;
  const lines = text.split("\n");
  const header = lines.findIndex((line) => /^\|\s*Project\s*\|\s*What it does\s*\|/.test(line));
  if (header === -1) return;
  let last = header + 1; // the |---|---| line
  while (last + 1 < lines.length && (lines[last + 1] ?? "").startsWith("|")) last++;
  // A generated domain starts with a placeholder row, replaced by its first project.
  const placeholder = lines.findIndex(
    (line, index) => index > header + 1 && index <= last && line.includes("pnpm new project"),
  );
  if (placeholder !== -1) lines.splice(placeholder, 1, row);
  else lines.splice(last + 1, 0, row);
  tree.write(file, lines.join("\n"));
}

export function readText(tree: Tree, file: string): string {
  const text = tree.read(file, "utf-8");
  if (text === null) throw new Error(`${file} is missing.`);
  return text;
}
