/**
 * What runs after a generator has written its files (Nx calls the returned callback, never on
 * `--dry-run`): installing, locking, generating contract types and formatting, so the result
 * passes `pnpm check` with no hand edits. Each step prints what it runs; a failing step stops
 * the rest and says how to run it again by hand.
 */
import { spawnSync } from "node:child_process";
import { type GeneratorCallback, logger, type Tree } from "@nx/devkit";

export interface Step {
  /** What the step does, for the log. */
  readonly title: string;
  readonly command: string;
  readonly args: readonly string[];
}

/**
 * The generator changed package.json files, so pnpm-lock.yaml must change too: pnpm installs with
 * a frozen lockfile when CI is set, which would refuse exactly that.
 */
export const PNPM_INSTALL: Step = {
  title: "Linking the new packages and updating pnpm-lock.yaml",
  command: "pnpm",
  args: ["install", "--no-frozen-lockfile"],
};

export const UV_LOCK: Step[] = [
  { title: "Adding the Python project to uv.lock", command: "uv", args: ["lock"] },
  { title: "Installing it into .venv", command: "uv", args: ["sync", "--locked"] },
];

/**
 * Formatting steps for the files a generator wrote, as `pnpm format` would format them, so
 * `pnpm format:check` passes.
 */
export function formatSteps(files: readonly string[]): Step[] {
  const typescript = files.filter((file) => /\.(ts|json|jsonc)$/.test(file));
  const python = files.filter((file) => file.endsWith(".py"));
  const steps: Step[] = [];
  if (typescript.length > 0) {
    steps.push({
      title: "Formatting with Biome",
      command: "pnpm",
      args: [
        "exec",
        "biome",
        "check",
        "--write",
        "--linter-enabled=false",
        "--no-errors-on-unmatched",
        ...typescript,
      ],
    });
  }
  if (python.length > 0) {
    steps.push(
      {
        title: "Sorting Python imports and __all__ with Ruff",
        command: "uv",
        args: ["run", "--frozen", "ruff", "check", "--select", "I,RUF022", "--fix", ...python],
      },
      {
        title: "Formatting with Ruff",
        command: "uv",
        args: ["run", "--frozen", "ruff", "format", ...python],
      },
    );
  }
  return steps;
}

/** The files the generator created or changed so far (not the deleted ones). */
export function writtenFiles(tree: Tree): string[] {
  return tree
    .listChanges()
    .filter((change) => change.type !== "DELETE")
    .map((change) => change.path);
}

/** A callback that runs the steps in order from the repository root, then prints `next`. */
export function runSteps(tree: Tree, steps: Step[], next: string[]): GeneratorCallback {
  const root = tree.root;
  return () => {
    for (const step of steps) runStep(root, step, next);
    logger.info(`\nDone. Next steps:\n${nextSteps(next)}`);
  };
}

/** Runs one step from `root`; on failure, throws with how to go on (`next`). */
export function runStep(root: string, step: Step, next: string[]): void {
  logger.info(`\n> ${step.title}: ${[step.command, ...step.args].join(" ")}`);
  const result = spawnSync(step.command, step.args, { cwd: root, stdio: "inherit" });
  if (result.error !== undefined || result.status !== 0) {
    throw new Error(
      `${step.title} failed (${[step.command, ...step.args].join(" ")}${
        result.error ? `: ${result.error.message}` : `, exit code ${result.status}`
      }). The files are written; fix the problem above, run that command from the repository root, then continue with the next steps:\n${nextSteps(next)}`,
    );
  }
}

function nextSteps(next: string[]): string {
  return next.map((line, index) => `  ${index + 1}. ${line}`).join("\n");
}

/** What every generator asks for after it ran: the catalog, then the checks. */
export const CHECK_STEPS = [
  "Run `pnpm knowledge` and commit docs/catalog/ with the rest: `pnpm check` fails while the catalog is stale.",
  "Run `pnpm check` before opening the pull request.",
];
