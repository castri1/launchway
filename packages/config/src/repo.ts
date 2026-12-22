/**
 * Finding a Launchway repository and its config from where a command runs. Packages work out the
 * repository root from the current folder, never from their own file's location: installed from
 * npm, they live under node_modules/, not in the repository's layout.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { LaunchwayConfig } from "./types.ts";

/** The file, relative to the repository root, that exports the repository's `config`. */
export const REPO_CONFIG_FILE = "platform/config/index.ts";

/** The files that together mark a repository root. */
const ROOT_MARKERS = ["pnpm-workspace.yaml", "nx.json"] as const;

/**
 * The repository root: `cwd` or the nearest folder above it with both `pnpm-workspace.yaml` and
 * `nx.json`. Throws when there is none, naming the folder it started from.
 */
export function findRepoRoot(cwd: string): string {
  let current = path.resolve(cwd);
  for (;;) {
    if (ROOT_MARKERS.every((marker) => existsSync(path.join(current, marker)))) return current;
    const parent = path.dirname(current);
    if (parent === current) {
      throw new Error(
        `${path.resolve(cwd)} is not inside a Launchway repository: no folder from there up holds both ${ROOT_MARKERS.join(" and ")}. Run the command from the repository.`,
      );
    }
    current = parent;
  }
}

/**
 * Loads the repository's config: the `config` that `<root>/platform/config/index.ts` exports,
 * which `defineConfig()` has already checked. Throws when the file is missing or exports no
 * config.
 */
export async function loadRepoConfig(root: string): Promise<LaunchwayConfig> {
  const file = path.join(root, REPO_CONFIG_FILE);
  if (!existsSync(file)) {
    throw new Error(
      `${file} is missing. A Launchway repository keeps its accounts, environments and pipeline settings there: export const config = defineConfig({ devops, environments, pipelines }).`,
    );
  }
  const module = (await import(pathToFileURL(file).href)) as { config?: unknown };
  const config = module.config;
  if (!isConfig(config)) {
    throw new Error(
      `${REPO_CONFIG_FILE} must export \`config\`, the result of defineConfig({ devops, environments, pipelines }) from @launchway/config.`,
    );
  }
  return config;
}

function isConfig(value: unknown): value is LaunchwayConfig {
  if (typeof value !== "object" || value === null) return false;
  const config = value as Record<string, unknown>;
  return (
    typeof config.devops === "object" &&
    config.devops !== null &&
    Array.isArray(config.environments) &&
    typeof config.pipelines === "object" &&
    config.pipelines !== null
  );
}
