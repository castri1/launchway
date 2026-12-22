/**
 * Copies the scripts the Prepare and Deploy steps run into a pipeline's build output, for the
 * Build action:
 *
 *   launchway-pipeline copy-steps <outdir>
 *
 * It copies `stacks-for.ts` and `change-sets.ts` under those names: the deploy buildspecs run
 * `node stacks-for.ts …` and `node change-sets.ts …` in the output. They are copied as
 * TypeScript sources, which the package ships in `scripts/` (installed from npm too): the output
 * folder is outside `node_modules`, so Node strips their types there, and they import only Node's
 * own modules and each other.
 */
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The scripts the deploy steps run, by the file name they have in the build output. */
export const STEP_SCRIPTS = ["stacks-for.ts", "change-sets.ts"] as const;

/**
 * The folder with the step scripts' sources: this folder when run from the source, and the
 * package's `scripts/` when run compiled (from `dist/scripts/`).
 */
export function stepScriptsDir(moduleUrl: string): string {
  const here = path.dirname(fileURLToPath(moduleUrl));
  return path.extname(moduleUrl) === ".ts" ? here : path.resolve(here, "../../scripts");
}

/** Copies every step script from `sourceDir` into `outdir` (created if missing). */
export function copySteps(sourceDir: string, outdir: string): string[] {
  const missing = STEP_SCRIPTS.filter((file) => !existsSync(path.join(sourceDir, file)));
  if (missing.length > 0) {
    throw new Error(
      `${sourceDir} has no ${missing.join(", ")}. The @launchway/pipelines package must ship its scripts/*.ts sources.`,
    );
  }
  mkdirSync(outdir, { recursive: true });
  return STEP_SCRIPTS.map((file) => {
    const target = path.join(outdir, file);
    copyFileSync(path.join(sourceDir, file), target);
    return target;
  });
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const [outdir] = args;
  if (outdir === undefined || args.length !== 1) {
    console.error("usage: launchway-pipeline copy-steps <outdir>");
    process.exitCode = 2;
  } else {
    try {
      for (const file of copySteps(stepScriptsDir(import.meta.url), outdir)) console.log(file);
    } catch (error) {
      console.error(`copy-steps: ${(error as Error).message}`);
      process.exitCode = 1;
    }
  }
}
