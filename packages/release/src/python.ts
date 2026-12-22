/**
 * Nx can't tell which Python projects a change in `uv.lock` affects (design.md section 6). So
 * each Python project's dependency set is exported with uv at both commits and compared: a
 * project whose set changed is affected, with every project that depends on it.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { CommandRunner } from "@launchway/platform-shared";
import type { NxGraph } from "./nx.ts";

export interface PythonProject {
  /** The Nx project name, such as `invoice-worker`. */
  readonly nxName: string;
  /** The uv package name from `[project] name` in its pyproject.toml, such as `orders-invoice-worker`. */
  readonly packageName: string;
}

/** `[project] name` of a pyproject.toml, without a TOML parser: the field is always a plain string. */
export function pyprojectName(text: string): string | undefined {
  let inProject = false;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      inProject = line === "[project]";
      continue;
    }
    if (!inProject) continue;
    const match = /^name\s*=\s*["']([^"']+)["']/.exec(line);
    if (match) return match[1];
  }
  return undefined;
}

/** The Nx projects that are Python packages (a pyproject.toml with a `[project]` name). */
export function pythonProjects(repoRoot: string, graph: NxGraph): PythonProject[] {
  const found: PythonProject[] = [];
  for (const project of graph.projects) {
    const file = path.join(repoRoot, project.root, "pyproject.toml");
    if (!existsSync(file)) continue;
    const packageName = pyprojectName(readFileSync(file, "utf8"));
    if (packageName !== undefined) found.push({ nxName: project.name, packageName });
  }
  return found;
}

/**
 * The dependency set of a package as uv resolves it from `uv.lock` in `cwd`, one requirement per
 * line, sorted; or uv's error, for example because the package doesn't exist at that commit.
 */
export async function uvExport(
  runner: CommandRunner,
  cwd: string,
  packageName: string,
): Promise<string | { error: string }> {
  const result = await runner.run(
    "uv",
    ["export", "--package", packageName, "--frozen", "--no-hashes", "--no-header", "--no-annotate"],
    { capture: true, cwd },
  );
  if (result.status === 127) {
    throw new Error("uv was not found. Fix: install uv (https://docs.astral.sh/uv/).");
  }
  if (result.status !== 0) return { error: result.stderr.trim() };
  return result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .sort()
    .join("\n");
}

/** The Python projects whose exported dependency set differs between the two trees. */
export async function changedPythonProjects(
  runner: CommandRunner,
  projects: readonly PythonProject[],
  baseTree: string,
  headTree: string,
): Promise<string[]> {
  const changed: string[] = [];
  for (const project of projects) {
    const [before, after] = await Promise.all([
      uvExport(runner, baseTree, project.packageName),
      uvExport(runner, headTree, project.packageName),
    ]);
    if (typeof after !== "string") {
      throw new Error(
        `\`uv export --package ${project.packageName} --frozen\` failed at the new commit: ${after.error}\nFix: run \`uv lock\` and commit uv.lock.`,
      );
    }
    // A package that can't be exported at the old commit is new (or was broken): affected.
    if (before !== after) changed.push(project.nxName);
  }
  return changed;
}
