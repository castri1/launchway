// `pnpm check:boundaries`: checks the dependency rules of docs/design.md section 3 on the Nx graph.
import { loadNxGraph } from "./nx-graph.ts";
import { checkBoundaries } from "./rules.ts";

const graph = await loadNxGraph();
const problems = checkBoundaries(graph);

if (problems.length === 0) {
  console.log(
    `check:boundaries: ${graph.projects.length} projects and ${graph.dependencies.length} dependencies follow the dependency rules.`,
  );
} else {
  console.error(
    `check:boundaries: ${problems.length} problem(s) (docs/design.md section 3, "Dependency rules"):\n`,
  );
  for (const problem of problems) console.error(`- ${problem}`);
  process.exitCode = 1;
}
