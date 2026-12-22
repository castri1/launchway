import { existsSync } from "node:fs";
import path from "node:path";
import { createProjectGraphAsync, type ProjectGraph, workspaceRoot } from "@nx/devkit";
import { findUndeclaredPythonImports } from "./python-imports.ts";
import { type BoundaryGraph, type GraphDependency, isLaunchwayPackage } from "./rules.ts";

/**
 * Reads the Nx project graph, which includes Python dependencies through @nxlv/python.
 * External packages (npm:…) are left out, except Launchway's own: in a repository created with
 * Launchway they are installed from npm, and the rules on them apply there too.
 * Python imports of workspace members that are not declared are added as extra edges.
 */
export async function loadNxGraph(): Promise<BoundaryGraph> {
  const graph = await createProjectGraphAsync({ exitOnError: false });
  const projects = Object.values(graph.nodes).map((node) => ({
    name: node.name,
    root: node.data.root,
    tags: node.data.tags ?? [],
    configFile: existsSync(path.join(workspaceRoot, node.data.root, "project.json"))
      ? ("project.json" as const)
      : ("package.json" as const),
  }));
  const dependencies = boundaryDependencies(graph);
  const declared = new Set(dependencies.map(({ source, target }) => `${source}\u0000${target}`));
  const undeclared = await findUndeclaredPythonImports(workspaceRoot, projects, declared);
  return { projects, dependencies: [...dependencies, ...undeclared] };
}

/**
 * The edges the rules check: between two projects, and from a project to one of Launchway's
 * packages installed from npm (an external node such as `npm:@launchway/pipelines`, or
 * `npm:@launchway/pipelines@<version>` when a second version is installed). Nx adds both from
 * package.json dependencies and from imports. Other npm packages are left out.
 */
export function boundaryDependencies(
  graph: Pick<ProjectGraph, "nodes" | "dependencies" | "externalNodes">,
): GraphDependency[] {
  const dependencies: GraphDependency[] = [];
  for (const { source, target } of Object.values(graph.dependencies).flat()) {
    if (!(source in graph.nodes)) continue;
    if (target in graph.nodes) {
      dependencies.push({ source, target });
      continue;
    }
    const external = graph.externalNodes?.[target];
    const packageName = external?.type === "npm" ? external.data.packageName : undefined;
    if (packageName !== undefined && isLaunchwayPackage(packageName)) {
      dependencies.push({ source, target, targetPackage: packageName });
    }
  }
  return dependencies;
}
