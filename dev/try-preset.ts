/**
 * `node dev/try-preset.ts`: proves, without a registry, that the preset creates a repository that
 * passes its own `pnpm check`. Nothing is published and nothing touches AWS.
 *
 * 1. Builds and packs every package as `pnpm check:packages` does (dev/check-packages.ts).
 * 2. For each case, creates a repository in a temporary folder the way create-launchway does: a
 *    minimal package.json and pnpm-workspace.yaml, `pnpm add -D nx @launchway/nx`, then
 *    `pnpm exec nx g @launchway/nx:preset --answers=<file> --no-interactive`. The differences,
 *    because the versions aren't published: pnpm-workspace.yaml overrides every `@launchway/*`
 *    package with its tarball (the preset keeps overrides it finds; it never writes any itself),
 *    and `pnpm add` takes @launchway/nx's tarball by path.
 * 3. Commits it (git init, as create-launchway's first commit), then runs `pnpm check` in it:
 *    lint, types, tests, synthesis with cdk-nag, and the repository checks. `check:lockfiles`
 *    accepts the tarballs because LAUNCHWAY_CHECK_LOCAL_TARBALLS names their folder.
 *
 * Cases: `plain` (two environments, no example) and `example` (the orders example, then one more
 * project with `pnpm new project`, then `pnpm check` again).
 *
 *   node dev/try-preset.ts [--case plain|example] [--keep]
 *
 * The temporary folder is removed after a success unless --keep is given, and kept after a
 * failure. Needs pnpm's store or the npm registry for third-party packages, uv, git and gitleaks
 * (the generated repository's pre-commit hook).
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  buildAndPack,
  CheckFailure,
  findPackages,
  mustRun,
  readCatalog,
} from "./check-packages.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const NAME = "try-preset";

const NX_ENV = { NX_DAEMON: "false", NX_NO_CLOUD: "true" };

/** Fake but valid answers: no placeholders, example.net addresses. */
function answers(name: string, example: boolean) {
  return {
    name,
    region: "us-east-1",
    github: { owner: "example-co", repo: name },
    devops: { account: "123456789012", alertEmail: "aws-devops@example.net" },
    environments: [
      { name: "staging", account: "234567890123", alertEmail: "aws-staging@example.net" },
      { name: "prod", account: "345678901234", alertEmail: "aws-prod@example.net" },
    ],
    codeowners: ["@example-co/platform"],
    example,
  };
}

function log(text: string): void {
  console.log(`${NAME}: ${text}`);
}

/** Runs a step in the new repository and logs how long it took. */
function step(
  title: string,
  command: string,
  args: readonly string[],
  cwd: string,
  fix: string,
  env: NodeJS.ProcessEnv = NX_ENV,
): string {
  const start = Date.now();
  log(`${title}: ${[command, ...args].join(" ")}`);
  const output = mustRun(title, command, args, cwd, fix, env);
  log(`${title}: done in ${((Date.now() - start) / 1000).toFixed(1)} s`);
  return output;
}

/** A folder as create-launchway prepares it, with every Launchway package overridden. */
function createFolder(dir: string, name: string, tarballs: Map<string, string>): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, "package.json"),
    `${JSON.stringify({ name, private: true }, null, 2)}\n`,
  );
  writeFileSync(
    path.join(dir, "pnpm-workspace.yaml"),
    [
      "packages: []",
      "allowBuilds:",
      "  nx: false",
      // Only for this proof: the versions aren't published.
      "overrides:",
      ...[...tarballs].map(([pkg, file]) => `  "${pkg}": "file:${file}"`),
      "",
    ].join("\n"),
  );
}

function tryCase(
  kind: "plain" | "example",
  work: string,
  tarballs: Map<string, string>,
  versions: { nx: string; launchway: string },
): void {
  const name = kind === "plain" ? "acme-platform" : "acme-example";
  const dir = path.join(work, name);
  const started = Date.now();
  log(`--- ${kind}: creating ${dir}`);
  createFolder(dir, name, tarballs);
  const answersFile = path.join(work, `${name}.answers.json`);
  writeFileSync(answersFile, `${JSON.stringify(answers(name, kind === "example"), null, 2)}\n`);

  step(
    "Installing Nx and @launchway/nx",
    "pnpm",
    // create-launchway adds `@launchway/nx@<version>` from the registry; here it is the tarball
    // (`pnpm add` looks the name up in the registry before it applies overrides).
    ["add", "-D", `nx@${versions.nx}`, `@launchway/nx@file:${tarballs.get("@launchway/nx")}`],
    dir,
    "check the tarball of @launchway/nx and its dependencies.",
  );
  step(
    "Running the preset",
    "pnpm",
    ["exec", "nx", "g", "@launchway/nx:preset", `--answers=${answersFile}`, "--no-interactive"],
    dir,
    "fix the preset (packages/nx/src/preset/) or what it runs after writing the files.",
  );
  step("git init", "git", ["init", "-q", "-b", "main"], dir, "check git.");
  step("Staging", "git", ["add", "-A"], dir, "check git.");
  step(
    "First commit (with the repository's pre-commit hook)",
    "git",
    [
      "-c",
      "user.name=try-preset",
      "-c",
      "user.email=try-preset@example.net",
      "commit",
      "-q",
      "-m",
      "Create the repository with Launchway",
    ],
    dir,
    "the pre-commit hook (gitleaks, Biome, Ruff) failed on what the preset wrote.",
  );
  // `pnpm check:lockfiles` accepts these tarballs of Launchway's packages, from this folder only:
  // a created repository installs them from the npm registry.
  const checkEnv = {
    ...NX_ENV,
    LAUNCHWAY_CHECK_LOCAL_TARBALLS: path.dirname(tarballs.get("@launchway/nx") as string),
  };
  step(
    "pnpm check",
    "pnpm",
    ["check"],
    dir,
    "fix what the check reports in the new repository.",
    checkEnv,
  );

  if (kind === "example") {
    step(
      "Adding a project",
      "pnpm",
      ["new", "project", "orders", "shipping-api", "--kind", "api", "--lang", "python"],
      dir,
      "fix the project generator in a repository that installs Launchway.",
    );
    step("pnpm knowledge", "pnpm", ["knowledge"], dir, "fix the knowledge catalog.");
    step(
      "pnpm check after the new project",
      "pnpm",
      ["check"],
      dir,
      "fix what the check reports.",
      checkEnv,
    );
  }
  log(`--- ${kind}: passed in ${((Date.now() - started) / 1000).toFixed(0)} s`);
}

function main(): number {
  const { values } = parseArgs({
    options: { case: { type: "string" }, keep: { type: "boolean", default: false } },
  });
  const cases = values.case === undefined ? ["plain", "example"] : [values.case];
  for (const kind of cases) {
    if (kind !== "plain" && kind !== "example") {
      console.error(`${NAME}: unknown case "${kind}": use plain or example.`);
      return 2;
    }
  }
  const work = mkdtempSync(path.join(tmpdir(), "launchway-try-preset-"));
  const started = Date.now();
  let passed = false;
  try {
    const packages = findPackages();
    buildAndPack(packages, work);
    const tarballs = new Map(packages.map((pkg) => [pkg.name, pkg.tarball as string]));
    const catalog = readCatalog(readFileSync(path.join(ROOT, "pnpm-workspace.yaml"), "utf8"));
    const nx = catalog.get("nx");
    const launchway = (
      JSON.parse(readFileSync(path.join(ROOT, "packages/nx/package.json"), "utf8")) as {
        version: string;
      }
    ).version;
    if (nx === undefined)
      throw new CheckFailure("pnpm-workspace.yaml has no catalog entry for nx.");
    for (const kind of cases) {
      tryCase(kind as "plain" | "example", work, tarballs, { nx, launchway });
    }
    log(`all passed in ${((Date.now() - started) / 1000).toFixed(0)} s`);
    passed = true;
    return 0;
  } catch (error) {
    if (!(error instanceof CheckFailure)) throw error;
    console.error(`\n${NAME}: ${error.message}\nThe work folder is kept in ${work}.`);
    return 1;
  } finally {
    if (passed && !values.keep) rmSync(work, { recursive: true, force: true });
    else if (passed) log(`the work folder is kept in ${work}.`);
  }
}

if (import.meta.main) {
  process.exitCode = main();
}
