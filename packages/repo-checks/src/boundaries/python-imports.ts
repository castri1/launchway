/**
 * Finds Python imports of other workspace members that the importing project does not declare.
 *
 * The uv workspace installs every member into one shared .venv, so `import launchway_billing`
 * works even when the project's pyproject.toml does not list it. The Nx graph only has the
 * declared dependencies, so such an import would slip past the dependency rules. This module
 * reads the imports from the source and turns the undeclared ones into graph edges.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { findFiles } from "../shared/files.ts";
import type { GraphDependency, GraphProject } from "./rules.ts";

export interface PythonImport {
  /** Top-level module, such as `launchway_common` for `from launchway_common.naming import x`. */
  module: string;
  /** 1-based line of the statement. */
  line: number;
}

/**
 * Replaces string literals with `""` and drops comments, keeping every newline so that line
 * numbers stay right. Handles single, double and triple quotes and backslash escapes.
 */
export function stripStringsAndComments(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const ch = source[i] as string;
    if (ch === "#") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const triple = source.startsWith(ch.repeat(3), i);
      const close = triple ? ch.repeat(3) : ch;
      i += close.length;
      let newlines = "";
      while (i < source.length) {
        if (source[i] === "\\") {
          if (source[i + 1] === "\n") newlines += "\n";
          i += 2;
          continue;
        }
        if (source.startsWith(close, i)) {
          i += close.length;
          break;
        }
        if (source[i] === "\n") {
          if (!triple) break; // An unterminated single-quoted string ends at the line.
          newlines += "\n";
        }
        i++;
      }
      out += `""${newlines}`;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

const IDENTIFIER = /^[A-Za-z_]\w*$/;
// A statement may follow a compound statement's colon on the same line: `try: import x`.
const IMPORT = /^(?:.*:\s*)?import\s+(.+)$/;
const FROM_IMPORT = /^(?:.*:\s*)?from\s+(\.*)\s*([A-Za-z_][\w.]*)?\s+import\b/;

/** Lists the absolute imports in a Python file. Relative imports (`from . import x`) are skipped. */
export function parsePythonImports(source: string): PythonImport[] {
  const lines = stripStringsAndComments(source).split("\n");
  const imports: PythonImport[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = index + 1;
    let logical = lines[index] as string;
    // Join backslash continuations into one logical line.
    while (logical.trimEnd().endsWith("\\") && index + 1 < lines.length) {
      logical = `${logical.trimEnd().slice(0, -1)} ${lines[++index]}`;
    }
    for (const raw of logical.split(";")) {
      const statement = raw.trim();
      const from = FROM_IMPORT.exec(statement);
      if (from) {
        const [, dots, name] = from;
        if (!dots && name) imports.push({ module: name.split(".")[0] as string, line });
        continue;
      }
      const plain = IMPORT.exec(statement);
      if (!plain) continue;
      for (const part of (plain[1] as string).split(",")) {
        const name =
          part
            .trim()
            .split(/\s+as\s+/)[0]
            ?.trim() ?? "";
        const top = name.split(".")[0] ?? "";
        if (IDENTIFIER.test(top)) imports.push({ module: top, line });
      }
    }
  }
  return imports;
}

/** Reads `[project] name` and `[tool.uv.build-backend] module-name` from a pyproject.toml. */
export function readPyproject(text: string): { name?: string; moduleNames: string[] } {
  let section = "";
  let name: string | undefined;
  const moduleNames: string[] = [];
  for (const rawLine of text.split("\n")) {
    const line = rawLine.replace(/\s+#.*$/, "").trim();
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) {
      section = (header[1] as string).trim();
      continue;
    }
    const entry = /^([\w-]+)\s*=\s*(.+)$/.exec(line);
    if (!entry) continue;
    const [, key, value] = entry as unknown as [string, string, string];
    const strings = [...value.matchAll(/"([^"]*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2] ?? "");
    if (section === "project" && key === "name" && strings[0]) name = strings[0];
    if (section === "tool.uv.build-backend" && key === "module-name") moduleNames.push(...strings);
  }
  return { name, moduleNames };
}

/**
 * The top-level modules a workspace member provides: `module-name` if set, else the packages
 * and modules under src/, else its name normalized (`launchway-common` → `launchway_common`).
 */
export function pythonModulesOf(projectDir: string, pyprojectText: string): string[] {
  const { name, moduleNames } = readPyproject(pyprojectText);
  if (moduleNames.length > 0) return moduleNames.map((m) => m.split(".")[0] as string);
  const src = path.join(projectDir, "src");
  if (existsSync(src)) {
    const found = readdirSync(src, { withFileTypes: true }).flatMap((entry) => {
      if (entry.isDirectory() && existsSync(path.join(src, entry.name, "__init__.py"))) {
        return [entry.name];
      }
      if (entry.isFile() && entry.name.endsWith(".py")) return [entry.name.slice(0, -3)];
      return [];
    });
    if (found.length > 0) return found;
  }
  return name ? [name.replace(/[-.]/g, "_").toLowerCase()] : [];
}

/**
 * Returns an edge for each workspace member that a Python project imports without declaring it.
 * `declared` holds the edges already in the Nx graph, as `source\0target`.
 */
export async function findUndeclaredPythonImports(
  workspaceRoot: string,
  projects: GraphProject[],
  declared: ReadonlySet<string>,
): Promise<GraphDependency[]> {
  const python = projects.flatMap((project) => {
    const pyproject = path.join(workspaceRoot, project.root, "pyproject.toml");
    if (!existsSync(pyproject)) return [];
    const text = readFileSync(pyproject, "utf8");
    const dir = path.join(workspaceRoot, project.root);
    return [
      { project, modules: pythonModulesOf(dir, text), distribution: readPyproject(text).name },
    ];
  });

  const owners = new Map<string, { project: string; distribution: string }>();
  for (const { project, modules, distribution } of python) {
    for (const module of modules) {
      owners.set(module, { project: project.name, distribution: distribution ?? project.name });
    }
  }

  const edges: GraphDependency[] = [];
  for (const { project } of python) {
    const found = new Set<string>();
    const dir = path.join(workspaceRoot, project.root);
    for (const file of await findFiles(dir, ["**/*.py"])) {
      const source = readFileSync(path.join(dir, file), "utf8");
      for (const { module, line } of parsePythonImports(source)) {
        const owner = owners.get(module);
        if (!owner || owner.project === project.name || found.has(owner.project)) continue;
        if (declared.has(`${project.name}\u0000${owner.project}`)) continue;
        found.add(owner.project);
        edges.push({
          source: project.name,
          target: owner.project,
          undeclaredImport: {
            module,
            file: path.posix.join(project.root, file),
            line,
            distribution: owner.distribution,
          },
        });
      }
    }
  }
  return edges;
}
