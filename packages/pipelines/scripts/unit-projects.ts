/**
 * Prints a deploy unit and every project it depends on, directly or not, comma-separated, for
 * the pipeline's Build action:
 *
 *   pnpm exec nx graph --file=<graph.json>
 *   node packages/pipelines/scripts/unit-projects.ts <graph.json> <unit>
 *
 * The Build action runs lint, typecheck and test on that list (`nx run-many -p <list>`), so a
 * change in a library is checked again in every pipeline that deploys it. Dependencies come from
 * Nx's project graph, TypeScript and Python alike (implicit dependencies included).
 */
import { readFileSync } from "node:fs";

interface ProjectGraphFile {
  readonly graph: {
    readonly nodes: Record<string, unknown>;
    readonly dependencies: Record<string, readonly { readonly target: string }[]>;
  };
}

/** The unit and its transitive dependencies (projects only, not npm packages), sorted. */
export function unitProjects(graphJson: string, unit: string): string[] {
  const { graph } = JSON.parse(graphJson) as ProjectGraphFile;
  if (!(unit in graph.nodes)) {
    throw new Error(`there is no Nx project named "${unit}" in the project graph.`);
  }
  const seen = new Set<string>([unit]);
  const queue = [unit];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    for (const { target } of graph.dependencies[current] ?? []) {
      // Edges to external packages (npm:…, pypi:…) are not projects.
      if (!(target in graph.nodes) || seen.has(target)) continue;
      seen.add(target);
      queue.push(target);
    }
  }
  return [...seen].sort();
}

if (import.meta.main) {
  const [file, unit] = process.argv.slice(2);
  if (file === undefined || unit === undefined) {
    console.error("usage: node unit-projects.ts <graph.json> <unit>");
    process.exitCode = 2;
  } else {
    try {
      console.log(unitProjects(readFileSync(file, "utf8"), unit).join(","));
    } catch (error) {
      console.error(`unit-projects: ${(error as Error).message}`);
      process.exitCode = 1;
    }
  }
}
