/** What the release tools ask Nx: the affected projects, and the project graph. */
import { readFileSync } from "node:fs";
import path from "node:path";
import type { CommandRunner } from "@launchway/platform-shared";

export interface NxProject {
  readonly name: string;
  /** The folder, relative to the repository root. */
  readonly root: string;
}

export interface NxGraph {
  readonly projects: readonly NxProject[];
  /** `source` depends on `target`. Only workspace projects, no npm packages. */
  readonly dependencies: readonly { readonly source: string; readonly target: string }[];
}

function nxBinary(repoRoot: string): string {
  return path.join(repoRoot, "node_modules", ".bin", "nx");
}

async function nx(runner: CommandRunner, repoRoot: string, args: string[]): Promise<string> {
  const result = await runner.run(nxBinary(repoRoot), args, { capture: true, cwd: repoRoot });
  if (result.status === 127) {
    throw new Error("Nx is not installed. Fix: run `pnpm install` first.");
  }
  if (result.status !== 0) {
    throw new Error(
      `\`nx ${args.join(" ")}\` failed (exit code ${result.status}):\n${(result.stderr || result.stdout).trim()}`,
    );
  }
  return result.stdout;
}

/** The last line of `output` that is a JSON array: Nx can print notices before it. */
export function parseJsonArray(output: string): string[] {
  const line = output
    .split("\n")
    .map((l) => l.trim())
    .reverse()
    .find((l) => l.startsWith("["));
  if (line === undefined) throw new Error(`Nx printed no JSON list:\n${output.trim()}`);
  const parsed: unknown = JSON.parse(line);
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
    throw new Error(`Nx printed something other than a list of project names: ${line}`);
  }
  return parsed;
}

/**
 * The projects Nx considers affected by the changes between `base` and `head`, including every
 * project that depends on a changed one. Nx reads the project graph from the working tree, so
 * the working tree should be `head`.
 */
export async function nxAffected(
  runner: CommandRunner,
  repoRoot: string,
  base: string,
  head: string,
): Promise<string[]> {
  const output = await nx(runner, repoRoot, [
    "show",
    "projects",
    "--affected",
    `--base=${base}`,
    `--head=${head}`,
    "--json",
  ]);
  return parseJsonArray(output);
}

/**
 * The projects Nx considers affected by a list of changed files. Nx can't compare the old and new
 * contents in this mode, so a package.json or pnpm-lock.yaml in the list affects more projects
 * than it would with `nxAffected`.
 */
export async function nxAffectedByFiles(
  runner: CommandRunner,
  repoRoot: string,
  files: readonly string[],
): Promise<string[]> {
  if (files.length === 0) return [];
  const output = await nx(runner, repoRoot, [
    "show",
    "projects",
    "--affected",
    `--files=${files.join(",")}`,
    "--json",
  ]);
  return parseJsonArray(output);
}

/** The project graph (`nx graph --file`), written to `file` and read back. */
export async function nxGraph(
  runner: CommandRunner,
  repoRoot: string,
  file: string,
): Promise<NxGraph> {
  await nx(runner, repoRoot, ["graph", `--file=${file}`]);
  return parseGraph(readFileSync(file, "utf8"));
}

export function parseGraph(text: string): NxGraph {
  const parsed = JSON.parse(text) as {
    graph?: {
      nodes?: Record<string, { name?: string; data?: { root?: string } }>;
      dependencies?: Record<string, { source: string; target: string }[]>;
    };
  };
  const nodes = parsed.graph?.nodes ?? {};
  const projects = Object.entries(nodes).map(([name, node]) => ({
    name: node.name ?? name,
    root: node.data?.root ?? "",
  }));
  const names = new Set(projects.map((p) => p.name));
  const dependencies = Object.values(parsed.graph?.dependencies ?? {})
    .flat()
    .filter((d) => names.has(d.source) && names.has(d.target))
    .map(({ source, target }) => ({ source, target }));
  return { projects, dependencies };
}

/** `names` and every project that depends on one of them, directly or not. */
export function withDependents(graph: NxGraph, names: Iterable<string>): Set<string> {
  const dependents = new Map<string, string[]>();
  for (const { source, target } of graph.dependencies) {
    dependents.set(target, [...(dependents.get(target) ?? []), source]);
  }
  const found = new Set<string>();
  const queue = [...names];
  for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
    if (found.has(name)) continue;
    found.add(name);
    queue.push(...(dependents.get(name) ?? []));
  }
  return found;
}
