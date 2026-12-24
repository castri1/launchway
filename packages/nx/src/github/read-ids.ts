/**
 * Prints `devops.github.ids` of the repository's config as JSON (`null` without them), loaded
 * the way the other Launchway commands load it. main.ts runs it as its own process after step 2
 * writes the IDs, so the config is read fresh, not from the module cache of the first load.
 */
import { findRepoRoot, loadRepoConfig } from "@launchway/config";

if (import.meta.main) {
  const config = await loadRepoConfig(findRepoRoot(process.cwd()));
  process.stdout.write(`${JSON.stringify(config.devops.github.ids ?? null)}\n`);
}
