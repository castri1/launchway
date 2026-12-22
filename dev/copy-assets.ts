/**
 * The second half of a package's `build` target, after `tsc -p tsconfig.build.json`: copies the
 * files in `src/` that are not TypeScript (generator templates, schema.json files…) into the
 * build output, at the place `tsc` puts the code next to them. The code finds them from its own
 * file (`import.meta.dirname`), so they must sit beside the compiled `.js` as they sit beside
 * the `.ts`. Fixtures are left out: only tests read them.
 *
 *   node ../../dev/copy-assets.ts      (from the package's folder)
 */
import { copyFileSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

interface BuildConfig {
  readonly compilerOptions: { readonly rootDir: string; readonly outDir: string };
}

/** The non-TypeScript files under `dir`, relative to it, without fixtures. */
export function assetFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
    .filter((file) => !file.endsWith(".ts") && !file.split(path.sep).includes("fixtures"))
    .sort();
}

export function copyAssets(packageDir: string): string[] {
  const config = JSON.parse(
    readFileSync(path.join(packageDir, "tsconfig.build.json"), "utf8"),
  ) as BuildConfig;
  const { rootDir, outDir } = config.compilerOptions;
  const src = path.join(packageDir, "src");
  // src/a/b.json goes where tsc puts src/a/b.ts: under outDir, at its path from rootDir.
  const target = path.join(packageDir, outDir, path.relative(path.join(packageDir, rootDir), src));
  const files = assetFiles(src);
  for (const file of files) {
    mkdirSync(path.dirname(path.join(target, file)), { recursive: true });
    copyFileSync(path.join(src, file), path.join(target, file));
  }
  return files;
}

if (import.meta.main) {
  const files = copyAssets(process.cwd());
  if (files.length > 0) console.log(`copy-assets: copied ${files.length} file(s) from src/.`);
}
