/**
 * Runs an Nx target for every project or for one: the root `pnpm lint`, `pnpm typecheck` and
 * `pnpm test` scripts call it.
 *
 *   node packages/repo-checks/src/run-target.ts <target>[,<target>…] [project] [-- extra nx args]
 *
 * With no project it runs `nx run-many -t <target>`; with one, `nx run <project>:<target>`.
 * An unknown project name fails with the closest project names. If the Python environment
 * (.venv) is missing, as in a fresh clone, it runs `uv sync --locked` first.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { findRepoRoot } from "@launchway/config";

const OUTPUT_STYLE = "--outputStyle=static-failures-only";

/** The nx arguments for the targets, for one project or for all of them. */
export function nxArgs(
  targets: string[],
  project: string | undefined,
  extra: string[] = [],
): string[] {
  if (project === undefined) return ["run-many", "-t", ...targets, OUTPUT_STYLE, ...extra];
  if (targets.length === 1) return ["run", `${project}:${targets[0]}`, OUTPUT_STYLE, ...extra];
  return ["run-many", "-t", ...targets, "-p", project, OUTPUT_STYLE, ...extra];
}

function distance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(
        (previous[j] as number) + 1,
        (current[j - 1] as number) + 1,
        (previous[j - 1] as number) + cost,
      );
    }
    previous = current;
  }
  return previous[b.length] as number;
}

/** Up to `limit` project names closest to `name`; names containing it come first. */
export function closestNames(name: string, names: string[], limit = 5): string[] {
  const wanted = name.toLowerCase();
  const scored = names.map((candidate) => {
    const lower = candidate.toLowerCase();
    const bare = lower.replace(/^@[^/]+\//, "");
    const contains = lower.includes(wanted) || wanted.includes(bare);
    const score = Math.min(distance(wanted, lower), distance(wanted, bare)) - (contains ? 100 : 0);
    return { candidate, score };
  });
  const close = scored.filter(
    ({ score }) => score < 0 || score <= Math.max(3, Math.floor(wanted.length / 2)),
  );
  return close
    .sort((a, b) => a.score - b.score || a.candidate.localeCompare(b.candidate))
    .slice(0, limit)
    .map(({ candidate }) => candidate);
}

/** Splits `<targets> [project] [-- extra…]`. */
export function parseArgs(argv: string[]): {
  targets: string[];
  project: string | undefined;
  extra: string[];
} {
  const separator = argv.indexOf("--");
  const own = separator === -1 ? argv : argv.slice(0, separator);
  const extra = separator === -1 ? [] : argv.slice(separator + 1);
  const [targetList = "", project] = own;
  const targets = targetList.split(",").filter(Boolean);
  if (targets.length === 0 || own.length > 2) {
    throw new Error("usage: launchway-run <target>[,<target>…] [project] [-- extra nx arguments]");
  }
  return { targets, project, extra };
}

async function main(): Promise<number> {
  // The repository the command runs in: pnpm runs root scripts from the root.
  const root = findRepoRoot(process.cwd());
  const { targets, project, extra } = parseArgs(process.argv.slice(2));

  if (!existsSync(path.join(root, ".venv"))) {
    console.log(
      "run-target: the Python environment (.venv) is missing; running `uv sync --locked` first.",
    );
    const sync = spawnSync("uv", ["sync", "--locked"], { cwd: root, stdio: "inherit" });
    if (sync.status !== 0) {
      console.error(
        "run-target: `uv sync --locked` failed. Install uv (https://docs.astral.sh/uv/) and run it again; " +
          "if the lockfile is out of date, run `uv lock` and commit uv.lock.",
      );
      return sync.status ?? 1;
    }
  }

  if (project !== undefined) {
    const { createProjectGraphAsync } = await import("@nx/devkit");
    const graph = await createProjectGraphAsync({ exitOnError: false });
    const names = Object.keys(graph.nodes).sort();
    if (!names.includes(project)) {
      const close = closestNames(project, names);
      console.error(
        `run-target: there is no project named "${project}". ` +
          (close.length > 0
            ? `Closest project names: ${close.join(", ")}.`
            : `Projects: ${names.join(", ")}.`) +
          " Run `pnpm exec nx show projects` to list them all.",
      );
      return 1;
    }
  }

  const nx = path.join(root, "node_modules", ".bin", "nx");
  if (!existsSync(nx)) {
    console.error("run-target: Nx is not installed. Fix: run `pnpm install` first.");
    return 1;
  }
  const result = spawnSync(nx, nxArgs(targets, project, extra), { cwd: root, stdio: "inherit" });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

if (import.meta.main) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(`run-target: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
