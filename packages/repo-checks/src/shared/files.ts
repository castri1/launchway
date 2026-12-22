import { glob } from "node:fs/promises";
import path from "node:path";

/** Folders that are never scanned: dependencies, caches, and tool output. */
export const SKIPPED_DIRS: ReadonlySet<string> = new Set([
  "node_modules",
  ".git",
  ".nx",
  ".venv",
  ".tools",
  "dist",
  "out-tsc",
  "coverage",
  "__pycache__",
  ".pytest_cache",
  ".ruff_cache",
]);

/**
 * Finds files under `root` that match any of `patterns`, skipping the folders in `skip`.
 * Returns repository-relative paths with forward slashes, sorted.
 */
export async function findFiles(
  root: string,
  patterns: string[],
  skip: ReadonlySet<string> = SKIPPED_DIRS,
): Promise<string[]> {
  const found: string[] = [];
  for await (const file of glob(patterns, {
    cwd: root,
    exclude: (name) => skip.has(path.basename(name)),
  })) {
    found.push(file.split(path.sep).join("/"));
  }
  return found.sort();
}

/** True if a repository-relative path matches any of the patterns. */
export function matchesAny(file: string, patterns: string[]): boolean {
  return patterns.some((pattern) => path.matchesGlob(file, pattern));
}

/** True if no segment of the path is one of the skipped folders. */
export function isOutsideSkippedDirs(
  file: string,
  skip: ReadonlySet<string> = SKIPPED_DIRS,
): boolean {
  return file.split("/").every((segment) => !skip.has(segment));
}
