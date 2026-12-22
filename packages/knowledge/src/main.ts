// `pnpm knowledge`: writes docs/catalog/catalog.json and docs/catalog/README.md from the code.
// `pnpm knowledge --check`: fails if the committed files differ from what the code produces.
//
// Both run `pnpm synth` first (cached by Nx when nothing changed), because routes, functions,
// stores, subscriptions and suppressions come from the synthesized templates in cdk.out/.
// `--no-synth` skips it and uses the templates already there.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { findRepoRoot } from "@launchway/config";
import { createProjectGraphAsync } from "@nx/devkit";
import { generateCatalog, importModule, MissingSynthError, type NxGraph } from "./generate.ts";
import {
  CATALOG_DIR,
  CATALOG_JSON,
  CATALOG_README,
  diffPaths,
  renderJson,
  renderReadme,
} from "./render.ts";

// The repository the command runs in: pnpm runs root scripts from the root.
const repoRoot = findRepoRoot(process.cwd());
const args = new Set(process.argv.slice(2));
const check = args.has("--check");

if (!args.has("--no-synth")) {
  try {
    execFileSync("pnpm", ["synth"], { cwd: repoRoot, stdio: "pipe", encoding: "utf8" });
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string };
    console.error(`${e.stdout ?? ""}${e.stderr ?? ""}`);
    console.error("knowledge: `pnpm synth` failed; fix the error above, then run this again.");
    process.exit(1);
  }
}

const graph = await loadGraph();
let catalog: Awaited<ReturnType<typeof generateCatalog>>;
try {
  catalog = await generateCatalog({ repoRoot, graph, importModule });
} catch (error) {
  if (error instanceof MissingSynthError) {
    console.error(`knowledge: ${error.message}`);
    process.exit(1);
  }
  throw error;
}

const files = [
  { file: CATALOG_JSON, content: renderJson(catalog, repoRoot) },
  { file: CATALOG_README, content: renderReadme(catalog) },
];

if (check) {
  const stale = files.filter(({ file, content }) => {
    const full = path.join(repoRoot, file);
    return !existsSync(full) || readFileSync(full, "utf8") !== content;
  });
  if (stale.length === 0) {
    console.log(`knowledge: ${CATALOG_DIR} matches the code.`);
  } else {
    console.error(
      `knowledge: ${stale.map((s) => s.file).join(" and ")} ${stale.length === 1 ? "is" : "are"} stale: the code says something else. Run \`pnpm knowledge\` and commit the result.`,
    );
    const committed = path.join(repoRoot, CATALOG_JSON);
    if (existsSync(committed)) {
      let before: unknown = null;
      try {
        before = JSON.parse(readFileSync(committed, "utf8"));
      } catch {
        // An unreadable file is simply stale.
      }
      const paths = diffPaths(before, JSON.parse(JSON.stringify(catalog)));
      if (paths.length > 0) console.error(`Changed in catalog.json:\n- ${paths.join("\n- ")}`);
    }
    process.exitCode = 1;
  }
} else {
  mkdirSync(path.join(repoRoot, CATALOG_DIR), { recursive: true });
  for (const { file, content } of files) writeFileSync(path.join(repoRoot, file), content);
  console.log(
    `knowledge: wrote ${CATALOG_JSON} and ${CATALOG_README}: ${catalog.domains.length} domain(s), ${catalog.projects.length} project(s), ${catalog.events.length} event(s), ${catalog.edges.length} edge(s), ${catalog.warnings.length} warning(s).`,
  );
  for (const warning of catalog.warnings) console.log(`  warning: ${warning}`);
}

/** The Nx project graph, keeping only workspace projects (not npm packages). */
async function loadGraph(): Promise<NxGraph> {
  const projectGraph = await createProjectGraphAsync({ exitOnError: false });
  const nodes = Object.values(projectGraph.nodes).map((node) => ({
    name: node.name,
    root: node.data.root,
    tags: (node.data.tags ?? []).filter((tag) => !tag.startsWith("npm:")),
  }));
  const names = new Set(nodes.map((node) => node.name));
  const dependencies = Object.values(projectGraph.dependencies)
    .flat()
    .filter((dep) => names.has(dep.source) && names.has(dep.target))
    .map(({ source, target }) => ({ source, target }));
  return { nodes, dependencies };
}
