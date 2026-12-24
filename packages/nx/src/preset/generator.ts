/**
 * `nx g @launchway/nx:preset --answers=<file>`: writes a whole new Launchway repository. Run by
 * `create-launchway` in the folder it made, after it has written a minimal package.json and
 * pnpm-workspace.yaml and installed `nx` and `@launchway/nx` (design.md section 10).
 *
 * A new repository is Launchway's own repository without the orders example, without
 * Launchway's sources (`packages/`, `dev/`) and without its history, with the answers' values:
 * the files come from `files/` (templates.ts: every file in its final form, with the answers'
 * tokens filled in), Launchway's documents (docs.ts) and `root-files.ts`, `next-steps.ts` and
 * `environments.ts` (rendered from the answers). With `example: true` the domain, event and project generators
 * add the orders example. After the files are written (never on `--dry-run`), the callback
 * installs, locks, formats and writes the knowledge catalog, so the
 * repository passes `pnpm check` from its first commit.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import {
  configFromAnswers,
  type LaunchwayAnswers,
  type LaunchwayConfig,
  validateAnswers,
} from "@launchway/config";
import { type GeneratorCallback, logger, type Tree } from "@nx/devkit";
import domainGenerator from "../domain/generator.ts";
import eventGenerator from "../event/generator.ts";
import projectGenerator from "../project/generator.ts";
import { runStep, type Step } from "../shared/tasks.ts";
import { loadDocs } from "./docs.ts";
import { renderEnvironments, renderEnvironmentsTest } from "./environments.ts";
import { NEXT_STEPS_FILE, nextStepsDoc } from "./next-steps.ts";
import { overridesBlock, readme } from "./root-files.ts";
import { fillTokens, readTemplates } from "./templates.ts";

export interface PresetOptions {
  /** Path to the answers file (JSON, `LaunchwayAnswers`). */
  readonly answers: string;
  readonly [option: string]: unknown;
}

/** What create-launchway writes before running the preset; the preset replaces them. */
export const REPLACED_FILES: readonly string[] = ["package.json", "pnpm-workspace.yaml", "nx.json"];

/** The version of this package: new repositories pin every `@launchway/*` package to it. */
export function presetVersion(): string {
  const manifest = JSON.parse(
    readFileSync(path.resolve(import.meta.dirname, "../../package.json"), "utf8"),
  ) as { version: string };
  return manifest.version;
}

/** Reads and checks the answers file; fails with every problem at once. */
export function readAnswers(file: string): LaunchwayAnswers {
  let answers: LaunchwayAnswers;
  try {
    answers = JSON.parse(readFileSync(path.resolve(file), "utf8")) as LaunchwayAnswers;
  } catch (error) {
    throw new Error(
      `Could not read the answers file ${file}: ${(error as Error).message}. Pass --answers=<path to a JSON file> (LaunchwayAnswers in @launchway/config).`,
    );
  }
  checkAnswers(answers);
  return answers;
}

/** Fails with every problem of the answers, one per line. */
export function checkAnswers(answers: LaunchwayAnswers): void {
  let problems: string[];
  try {
    problems = validateAnswers(answers);
  } catch (error) {
    problems = [`The answers are not in the expected shape: ${(error as Error).message}`];
  }
  if (problems.length > 0) {
    throw new Error(
      `The answers have ${problems.length} problem(s):\n${problems.map((p) => `- ${p}`).join("\n")}`,
    );
  }
}

/** Where the preset's files come from: the templates (unfilled) and Launchway's documents. */
export interface PresetSources {
  readonly templates: ReadonlyMap<string, string>;
  readonly docs: Readonly<Record<string, string>>;
}

export function loadSources(): PresetSources {
  return { templates: readTemplates(), docs: loadDocs() };
}

/** The files rendered in code from the answers, which neither source may hold. */
export const RENDERED_FILES: readonly string[] = [
  "README.md",
  NEXT_STEPS_FILE,
  "platform/config/environments.ts",
  "platform/config/environments.test.ts",
];

/** Every file of the new repository, by path, before the example and the callback. */
export function presetFiles(
  answers: LaunchwayAnswers,
  sources: PresetSources,
  version: string,
  date: string,
): Map<string, string> {
  const config: LaunchwayConfig = configFromAnswers(answers);
  const tokens = { name: answers.name, owners: answers.codeowners.join(" "), date, version };
  const files = new Map<string, string>();
  for (const [file, text] of sources.templates) files.set(file, fillTokens(text, tokens));
  for (const [file, text] of Object.entries(sources.docs)) files.set(file, text);
  for (const file of RENDERED_FILES) {
    if (files.has(file)) {
      throw new Error(
        `The preset renders ${file} from the answers, but its templates or documents hold one too: remove it from packages/nx/src/preset/files/.`,
      );
    }
  }
  files.set("README.md", readme(answers, config));
  files.set(NEXT_STEPS_FILE, nextStepsDoc(answers, config));
  files.set("platform/config/environments.ts", renderEnvironments(config));
  files.set("platform/config/environments.test.ts", renderEnvironmentsTest(config));
  return new Map([...files].sort(([a], [b]) => a.localeCompare(b)));
}

/** Fails if the folder already holds files the preset would write: it never overwrites. */
function refuseExisting(tree: Tree, files: Map<string, string>): void {
  const existing = [...files.keys()].filter(
    (file) => !REPLACED_FILES.includes(file) && tree.exists(file),
  );
  if (tree.exists("domains") && tree.children("domains").some((c) => c !== ".gitkeep")) {
    existing.push("domains/");
  }
  if (existing.length === 0) return;
  const shown = existing.slice(0, 8).join(", ");
  throw new Error(
    `This folder already holds a repository (${shown}${existing.length > 8 ? `, and ${existing.length - 8} more` : ""}). The preset only creates new repositories, in a folder with nothing but package.json and pnpm-workspace.yaml, and never overwrites files. To bring a newer Launchway into an existing repository, run \`pnpm launchway update\`.`,
  );
}

/**
 * The root `prepare` script installs the git hooks (lefthook), which needs a git repository of
 * this folder's own: one inside another repository would put the hooks in that one.
 */
const GIT_INIT: Step = {
  title: "Starting the git repository (lefthook installs its hooks in it)",
  command: "git",
  args: ["init", "-b", "main"],
};

/** Whether `root` is the top of a git working tree. */
function isRepositoryRoot(root: string): boolean {
  const result = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: root,
    encoding: "utf8",
  });
  return result.status === 0 && realpathSync(result.stdout.trim()) === realpathSync(root);
}

const INSTALL: Step[] = [
  // The preset rewrote package.json after create-launchway's `pnpm add`, so the lockfile must
  // change: pnpm installs with a frozen lockfile when CI is set, which would refuse it.
  {
    title: "Installing the Node.js packages",
    command: "pnpm",
    args: ["install", "--no-frozen-lockfile"],
  },
  { title: "Locking the Python workspace (uv.lock)", command: "uv", args: ["lock"] },
  { title: "Installing the Python tools into .venv", command: "uv", args: ["sync", "--locked"] },
];

const FINISH: Step[] = [
  {
    title: "Installing oasdiff for `pnpm check:contracts` (pinned, checked by SHA256)",
    command: "bash",
    args: ["node_modules/@launchway/repo-checks/scripts/install-oasdiff.sh"],
  },
  { title: "Formatting with Biome and Ruff", command: "pnpm", args: ["format"] },
  {
    title: "Writing the knowledge catalog (docs/catalog/)",
    command: "pnpm",
    args: ["knowledge"],
  },
];

const NEXT = [
  "Commit everything: `git add -A && git commit -m 'Create the repository with Launchway'`.",
  "Follow NEXT-STEPS.md: put the repository on GitHub with `pnpm github:setup`, then set up the devops account and each environment.",
  "Run `pnpm check` before every pull request.",
];

/** The orders example, through the generators, in the order its pieces depend on each other. */
async function addExample(tree: Tree): Promise<GeneratorCallback[]> {
  return [
    await domainGenerator(tree, { name: "orders" }),
    await eventGenerator(tree, { domain: "orders", name: "OrderCreated", producer: "orders-api" }),
    await projectGenerator(tree, { domain: "orders", name: "orders-api", kind: "api", lang: "ts" }),
    await projectGenerator(tree, {
      domain: "orders",
      name: "invoice-worker",
      kind: "worker",
      lang: "python",
      event: "OrderCreated",
    }),
  ];
}

export default async function presetGenerator(
  tree: Tree,
  options: PresetOptions,
): Promise<GeneratorCallback> {
  if (typeof options.answers !== "string" || options.answers === "") {
    throw new Error(
      "Pass --answers=<path to a JSON file> (LaunchwayAnswers in @launchway/config).",
    );
  }
  const answers = readAnswers(options.answers);
  const files = presetFiles(
    answers,
    loadSources(),
    presetVersion(),
    new Date().toISOString().slice(0, 10),
  );
  refuseExisting(tree, files);

  // pnpm overrides already in the folder (a local registry or tarballs, for testing) stay.
  const overrides = overridesBlock(tree.read("pnpm-workspace.yaml", "utf-8") ?? "");
  if (overrides !== "") {
    const workspace = files.get("pnpm-workspace.yaml") as string;
    files.set("pnpm-workspace.yaml", `${workspace.trimEnd()}\n\n${overrides.trimEnd()}\n`);
  }

  for (const [file, text] of files) tree.write(file, text);

  const example = answers.example === true ? await addExample(tree) : [];

  return async () => {
    const root = tree.root;
    if (!isRepositoryRoot(root)) runStep(root, GIT_INIT, NEXT);
    for (const step of INSTALL) runStep(root, step, NEXT);
    for (const callback of example) await callback();
    for (const step of FINISH) runStep(root, step, NEXT);
    logger.info(
      `\nCreated ${answers.name}${answers.example === true ? " with the orders example" : ""}. Next steps:\n${NEXT.map((line, i) => `  ${i + 1}. ${line}`).join("\n")}`,
    );
  };
}
