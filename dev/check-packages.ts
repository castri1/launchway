/**
 * `pnpm check:packages`: proves that Launchway's npm packages (packages/*) work once published,
 * outside this repository, and carry none of its private values. Nothing is published.
 *
 * 1. Builds every package (`nx run-many -t build`) and packs it with `pnpm pack` (which applies
 *    publishConfig and turns `catalog:` and `workspace:*` into versions) into a temporary folder.
 * 2. Checks each tarball: its package.json (no `private`, `workspace:` or `catalog:`; every export
 *    and bin target present; bins start with `#!/usr/bin/env node`; MIT, README.md and LICENSE;
 *    `repository` (with `directory`), `homepage` and `bugs` pointing at Launchway's GitHub
 *    repository (`repository` in the root package.json), which npm provenance requires;
 *    `publishConfig` reduced to `access: public`);
 *    for @launchway/nx, that `nx-migrations.packageGroup` lists every other package and every
 *    migration points at compiled code;
 *    no test file, test helper, fixture, cdk.out, node_modules or out-tsc; read from the tarball
 *    itself, only regular files and folders under package/; and no private value
 *    (dev/private-values.ts) in any path or file: no 12-digit number but the placeholder account
 *    IDs, no email address outside the example domains, none of the values in
 *    LAUNCHWAY_PRIVATE_VALUES if it is set, and Launchway's GitHub owner only in those three
 *    package.json fields, while they are exactly as expected.
 * 3. Installs all the tarballs into a new project in the temporary folder, with pnpm, no
 *    hoisting (a package sees only what it declares) and the peers this repository uses. Then:
 *    imports every export and every compiled module under Node (code under node_modules must be
 *    JavaScript: Node does not strip types there); runs every bin with --help; type-checks a
 *    consumer of every library with `tsc` (skipLibCheck off); runs `launchway-pipeline
 *    unit-projects`, and `launchway-pipeline copy-steps` then the copied `change-sets.ts` outside
 *    node_modules, as a pipeline's steps do; runs a generator from the installed @launchway/nx in a
 *    minimal Nx workspace (`launchway new domain demo --dry-run`); and runs `create-launchway
 *    --dry-run` from an answers file, with an empty AWS config and no sign-in check (no AWS,
 *    GitHub or network).
 *
 *   [LAUNCHWAY_PRIVATE_VALUES=<values>] pnpm check:packages [--keep] [--require-private-values]
 *
 * LAUNCHWAY_PRIVATE_VALUES is optional, except with --require-private-values: an empty one then
 * fails the check before it builds. It is read once and removed from the environment of every
 * command the check runs. A release scans its tarballs with it in dev/release/pack.ts, which
 * always requires it.
 *
 * The temporary folder is removed after a success unless --keep is given, and kept after a
 * failure so it can be inspected. The install needs the npm registry, or pnpm's store with these
 * versions in it.
 */
import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  CheckFailure,
  childEnv,
  launchwayRepository,
  type ScanRules,
  scanRules,
  scanTarball,
  sourceFields,
} from "./private-values.ts";

export { CheckFailure, launchwayRepository, scanRules, scanTarball, sourceFields };

const ROOT = path.resolve(import.meta.dirname, "..");
const NAME = "check:packages";

/** Paths a package must not ship: tests, their helpers and fixtures, and build leftovers. */
const FORBIDDEN_PATHS: readonly { readonly pattern: RegExp; readonly what: string }[] = [
  { pattern: /\.(test|spec)\.(d\.)?[cm]?[jt]s(\.map)?$/, what: "a test file" },
  {
    pattern: /(^|\/)(test-helpers|test-fixtures?|testing)\.(d\.)?[cm]?[jt]s(\.map)?$/,
    what: "a test helper",
  },
  { pattern: /(^|\/)vitest\.config\.[cm]?[jt]s$/, what: "a test configuration" },
  { pattern: /(^|\/)fixtures\//, what: "a test fixture" },
  { pattern: /(^|\/)cdk\.out\//, what: "synthesized templates (cdk.out)" },
  { pattern: /(^|\/)node_modules\//, what: "installed dependencies (node_modules)" },
  { pattern: /(^|\/)out-tsc\//, what: "type-check output (out-tsc)" },
  { pattern: /\.tsbuildinfo$/, what: "a TypeScript build-info file" },
];

/**
 * Files the code finds from its own location at runtime, beside the compiled code or at the
 * package root: if one is missing, the package breaks only when that code runs.
 */
const REQUIRED_FILES: Readonly<Record<string, readonly string[]>> = {
  "@launchway/cdk-patterns": ["schemas/flags.schema.json"],
  "@launchway/nx": [
    "generators.json",
    "migrations.json",
    "dist/domain/schema.json",
    "dist/domain/files/infra/flags.json.template",
    "dist/project/schema.json",
    "dist/event/schema.json",
    // The preset: its schema, and what it takes from this repository (dev/preset-reference.ts).
    "dist/preset/schema.json",
    "dist/preset/reference.json",
  ],
  // `launchway-pipeline copy-steps` copies these TypeScript sources into a pipeline's build output.
  "@launchway/pipelines": ["scripts/stacks-for.ts", "scripts/change-sets.ts"],
  "@launchway/repo-checks": ["oasdiff.yaml", "scripts/install-oasdiff.sh"],
};

/** The peers of the packages and the tools the checks run, at this repository's versions. */
const CONSUMER_DEPENDENCIES = [
  "aws-cdk-lib",
  "constructs",
  "nx",
  "@nx/devkit",
  "@types/node",
  // TypeScript 7 gives `tsc`; TypeScript 6 the API Nx loads, as in this repository.
  "@typescript/native",
  "typescript",
];

interface PackageManifest {
  name: string;
  version: string;
  private?: boolean;
  license?: string;
  exports?: Record<string, unknown>;
  bin?: Record<string, string>;
  publishConfig?: Record<string, unknown>;
  repository?: unknown;
  homepage?: unknown;
  bugs?: unknown;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  "nx-migrations"?: { migrations?: string; packageGroup?: (string | { package: string })[] };
}

export interface LaunchwayPackage {
  /** The folder in packages/, such as `cdk-patterns`. */
  readonly folder: string;
  readonly name: string;
  tarball?: string;
  /** The unpacked tarball (its `package/` folder). */
  unpacked?: string;
  /** Every file in the tarball, relative to `package/`, with `/` separators. */
  files?: string[];
  manifest?: PackageManifest;
}

const problems: string[] = [];
const problem = (text: string) => problems.push(text);

function run(
  command: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv = {},
): SpawnSyncReturns<string> {
  return spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    // Never LAUNCHWAY_PRIVATE_VALUES (scanRules() has taken it out of process.env already).
    env: childEnv(env),
    maxBuffer: 64 * 1024 * 1024,
  });
}

/** Runs a step that must succeed; on failure, stops with its output and `fix`. */
export function mustRun(
  step: string,
  command: string,
  args: readonly string[],
  cwd: string,
  fix: string,
  env: NodeJS.ProcessEnv = {},
): string {
  const result = run(command, args, cwd, env);
  if (result.error !== undefined || result.status !== 0) {
    throw new CheckFailure(
      `${step} failed (\`${[command, ...args].join(" ")}\` in ${cwd}, ${
        result.error ? result.error.message : `exit code ${result.status}`
      }):\n${indent(`${result.stdout ?? ""}${result.stderr ?? ""}`.trim())}\nFix: ${fix}`,
    );
  }
  return result.stdout;
}

const indent = (text: string) =>
  text
    .split("\n")
    .map((line) => `    ${line}`)
    .join("\n");

function log(text: string): void {
  console.log(`${NAME}: ${text}`);
}

/** Every file under `dir`, relative to it, with `/` separators, sorted. */
function listFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"),
    )
    .sort();
}

/** The catalog of pnpm-workspace.yaml: `name: version` lines under `catalog:`. */
export function readCatalog(yaml: string): Map<string, string> {
  const catalog = new Map<string, string>();
  const lines = yaml.split("\n");
  const start = lines.indexOf("catalog:");
  if (start === -1) return catalog;
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    if (!line.startsWith("  ")) break;
    const match = /^ {2}"?([^":]+)"?:\s*(\S+)/.exec(line);
    if (match) catalog.set(match[1] as string, match[2] as string);
  }
  return catalog;
}

/** The string targets of an `exports` (or `bin`) value, at any depth. */
function targetsOf(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (value === null || typeof value !== "object") return [];
  return Object.values(value).flatMap(targetsOf);
}

export function findPackages(): LaunchwayPackage[] {
  return readdirSync(path.join(ROOT, "packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .filter((entry) => existsSync(path.join(ROOT, "packages", entry.name, "package.json")))
    .map((entry) => {
      const manifest = JSON.parse(
        readFileSync(path.join(ROOT, "packages", entry.name, "package.json"), "utf8"),
      ) as PackageManifest;
      return { folder: entry.name, name: manifest.name };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function buildAndPack(packages: LaunchwayPackage[], work: string): void {
  log(`building ${packages.length} packages`);
  mustRun(
    "Building the packages",
    "pnpm",
    [
      "exec",
      "nx",
      "run-many",
      "-t",
      "build",
      "-p",
      packages.map((pkg) => pkg.name).join(","),
      "--outputStyle=static-failures-only",
    ],
    ROOT,
    "fix the build error above (`pnpm exec nx run <package>:build` runs one build), then run `pnpm check:packages` again.",
  );

  log("packing them with pnpm pack");
  const tarballs = path.join(work, "tarballs");
  mkdirSync(tarballs, { recursive: true });
  for (const pkg of packages) {
    const dir = path.join(ROOT, "packages", pkg.folder);
    const output = mustRun(
      `Packing ${pkg.name}`,
      "pnpm",
      ["pack", "--pack-destination", tarballs, "--json"],
      dir,
      `fix what \`pnpm pack\` reports above for packages/${pkg.folder}.`,
    );
    pkg.tarball = (JSON.parse(output) as { filename: string }).filename;
    const unpackTo = path.join(work, "unpacked", pkg.folder);
    mkdirSync(unpackTo, { recursive: true });
    mustRun("Unpacking", "tar", ["-xzf", pkg.tarball, "-C", unpackTo], work, "check `tar`.");
    pkg.unpacked = path.join(unpackTo, "package");
    pkg.files = listFiles(pkg.unpacked);
    pkg.manifest = JSON.parse(
      readFileSync(path.join(pkg.unpacked, "package.json"), "utf8"),
    ) as PackageManifest;
  }
}

function checkTarball(pkg: LaunchwayPackage, repository: string, rules: ScanRules): void {
  const where = `${pkg.name} (packages/${pkg.folder})`;
  const manifest = pkg.manifest as PackageManifest;
  const files = pkg.files as string[];
  const unpacked = pkg.unpacked as string;

  if (manifest.private === true) {
    problem(
      `${where}: package.json has "private": true, so it cannot be published. Fix: remove it.`,
    );
  }
  if (manifest.license !== "MIT") {
    problem(`${where}: "license" is ${JSON.stringify(manifest.license)}. Fix: set it to "MIT".`);
  }
  for (const required of REQUIRED_FILES[pkg.name] ?? []) {
    if (!files.includes(required)) {
      problem(
        `${where}: the tarball has no ${required}, which the code reads at runtime. Fix: keep it in "files" of packages/${pkg.folder}/package.json, and for files under src/, check that the build copies it into dist/ (dev/copy-assets.ts).`,
      );
    }
  }
  for (const required of ["README.md", "LICENSE"]) {
    if (!files.includes(required)) {
      problem(
        `${where}: the tarball has no ${required}. Fix: add packages/${pkg.folder}/${required} and list it in "files".`,
      );
    }
  }
  // pnpm pack applies publishConfig's exports and bin and keeps only what npm reads at publish.
  const leftover = Object.keys(manifest.publishConfig ?? {}).filter((key) => key !== "access");
  if (leftover.length > 0) {
    problem(
      `${where}: the packed package.json still has publishConfig.${leftover.join(", publishConfig.")}, so pnpm did not apply it. Fix: pack with \`pnpm pack\`, never \`npm pack\`.`,
    );
  }
  if (manifest.publishConfig?.access !== "public") {
    problem(
      `${where}: "publishConfig.access" is ${JSON.stringify(manifest.publishConfig?.access)}; a scoped package is private by default on npm. Fix: set "publishConfig": { "access": "public", … } in packages/${pkg.folder}/package.json.`,
    );
  }
  const expected = sourceFields(pkg.folder, repository);
  for (const field of ["repository", "homepage", "bugs"] as const) {
    if (JSON.stringify(manifest[field]) !== JSON.stringify(expected[field])) {
      problem(
        `${where}: "${field}" is ${JSON.stringify(manifest[field])}, not ${JSON.stringify(expected[field])}. npm provenance requires "repository.url" to match the GitHub repository the package is published from. Fix: set it in packages/${pkg.folder}/package.json exactly as shown (same key order).`,
      );
    }
  }
  for (const field of [
    "dependencies",
    "peerDependencies",
    "optionalDependencies",
    "devDependencies",
  ] as const) {
    for (const [dependency, range] of Object.entries(manifest[field] ?? {})) {
      if (range.startsWith("workspace:") || range.startsWith("catalog:")) {
        problem(
          `${where}: ${field}.${dependency} is "${range}" in the tarball, which no registry install can resolve. Fix: give it a catalog entry in pnpm-workspace.yaml and write "catalog:" (pnpm pack turns it into the version).`,
        );
      }
    }
  }
  for (const target of targetsOf(manifest.exports)) {
    if (!files.includes(target.replace(/^\.\//, ""))) {
      problem(
        `${where}: the export target ${target} is not in the tarball. Fix: make "publishConfig.exports" point at files the build writes, and keep their folders in "files".`,
      );
    }
    if (/\.[cm]?ts$/.test(target) && !/\.d\.[cm]?ts$/.test(target)) {
      problem(
        `${where}: the export target ${target} is TypeScript source; Node does not strip types under node_modules. Fix: point "publishConfig.exports" at the compiled .js (and .d.ts for "types").`,
      );
    }
  }
  for (const [bin, target] of Object.entries(manifest.bin ?? {})) {
    const file = target.replace(/^\.\//, "");
    if (!files.includes(file)) {
      problem(
        `${where}: the bin ${bin} points at ${target}, which is not in the tarball. Fix: point "publishConfig.bin" at the compiled file in dist/.`,
      );
    } else if (
      !readFileSync(path.join(unpacked, file), "utf8").startsWith("#!/usr/bin/env node\n")
    ) {
      problem(
        `${where}: the bin ${bin} (${target}) does not start with "#!/usr/bin/env node". Fix: make that the first line of its source file.`,
      );
    }
  }

  for (const file of files) {
    for (const { pattern, what } of FORBIDDEN_PATHS) {
      if (pattern.test(file)) {
        problem(
          `${where}: the tarball contains ${what}: ${file}. Fix: exclude it in "files" of packages/${pkg.folder}/package.json (a "!pattern" entry) and from tsconfig.build.json.`,
        );
      }
    }
  }
  for (const found of scanTarball(pkg, rules)) problem(found);
}

/** Whether this run must have LAUNCHWAY_PRIVATE_VALUES: with --require-private-values. */
export function requiresPrivateValues(argv: readonly string[]): boolean {
  return argv.includes("--require-private-values");
}

/**
 * `launchway update` raises every package through @launchway/nx's Nx migrations: its
 * `packageGroup` must list every other package, and each migration in its migrations.json must
 * point at compiled code in the tarball.
 */
function checkMigrations(packages: LaunchwayPackage[]): void {
  const nx = packages.find((pkg) => pkg.name === "@launchway/nx");
  if (nx?.manifest === undefined || nx.unpacked === undefined || nx.files === undefined) return;
  const where = "@launchway/nx (packages/nx)";
  const config = nx.manifest["nx-migrations"];
  if (config?.migrations !== "./migrations.json") {
    problem(
      `${where}: package.json has no "nx-migrations": { "migrations": "./migrations.json" }, so nx migrate finds no migrations. Fix: add it (packages/nx/MIGRATIONS.md).`,
    );
    return;
  }
  const group = (config.packageGroup ?? []).map((entry) =>
    typeof entry === "string" ? entry : entry.package,
  );
  const expected = packages
    .map((pkg) => pkg.name)
    .filter((name) => name.startsWith("@launchway/") && name !== nx.name);
  const missing = expected.filter((name) => !group.includes(name));
  const unknown = group.filter((name) => !expected.includes(name));
  if (missing.length > 0 || unknown.length > 0) {
    problem(
      `${where}: "nx-migrations.packageGroup" in package.json must list every other @launchway/* package, which launchway update raises with it.${
        missing.length > 0 ? ` Missing: ${missing.join(", ")}.` : ""
      }${unknown.length > 0 ? ` Not a package in packages/: ${unknown.join(", ")}.` : ""} Fix: make the list match packages/.`,
    );
  }
  const collection = JSON.parse(
    readFileSync(path.join(nx.unpacked, "migrations.json"), "utf8"),
  ) as { generators?: Record<string, { implementation?: string; factory?: string }> };
  for (const [name, migration] of Object.entries(collection.generators ?? {})) {
    const target = (migration.implementation ?? migration.factory ?? "").split("#")[0] ?? "";
    const file = path.posix.normalize(target.replace(/^\.\//, "")).replace(/(\.js)?$/, ".js");
    if (!target.startsWith("./dist/") || !nx.files.includes(file)) {
      problem(
        `${where}: the migration "${name}" in migrations.json points at "${target}", not at compiled code in the tarball (${file}). Fix: point "implementation" at ./dist/migrations/<version>/<name> (MIGRATIONS.md).`,
      );
    }
  }
}

/** A new project that installs every tarball, as a repository created with Launchway would. */
function createConsumer(packages: LaunchwayPackage[], work: string): string {
  const consumer = path.join(work, "consumer");
  mkdirSync(consumer, { recursive: true });
  const catalog = readCatalog(readFileSync(path.join(ROOT, "pnpm-workspace.yaml"), "utf8"));
  const dependencies: Record<string, string> = {};
  for (const pkg of packages) dependencies[pkg.name] = `file:${pkg.tarball}`;
  for (const name of CONSUMER_DEPENDENCIES) {
    const version = catalog.get(name);
    if (version === undefined) {
      throw new CheckFailure(
        `pnpm-workspace.yaml has no catalog entry for ${name}, which the check installs. Fix: add it, or update CONSUMER_DEPENDENCIES in dev/check-packages.ts.`,
      );
    }
    dependencies[name] = version;
  }
  writeFileSync(
    path.join(consumer, "package.json"),
    `${JSON.stringify(
      { name: "launchway-packages-check", private: true, type: "module", dependencies },
      null,
      2,
    )}\n`,
  );
  // The packages depend on each other by version (0.0.0, not published): the overrides point
  // those at the tarballs. No hoisting: a package that uses an undeclared dependency fails.
  const overrides = packages.map((pkg) => `  "${pkg.name}": "file:${pkg.tarball}"`).join("\n");
  writeFileSync(
    path.join(consumer, "pnpm-workspace.yaml"),
    [
      "overrides:",
      overrides,
      "hoist: false",
      "allowBuilds:",
      "  esbuild: false",
      "  nx: false",
      "",
    ].join("\n"),
  );
  // A minimal Nx workspace, enough for the generators' dry run.
  writeFileSync(path.join(consumer, "nx.json"), "{}\n");
  writeFileSync(
    path.join(consumer, "tsconfig.json"),
    `${JSON.stringify({ files: [], references: [] }, null, 2)}\n`,
  );
  writeFileSync(path.join(consumer, "pyproject.toml"), "[tool.uv.workspace]\nmembers = [\n]\n");

  log("installing the tarballs into a new project");
  mustRun(
    "Installing the tarballs",
    "pnpm",
    ["install", "--prefer-offline", "--reporter=append-only"],
    consumer,
    "if a package is missing or a version does not exist, check the dependencies of the package named above; if the registry is unreachable, run the check again with network access.",
  );
  return consumer;
}

/** Imports every export of every package, and every compiled module, under Node. */
function checkImports(packages: LaunchwayPackage[], consumer: string): void {
  log("importing every export and every compiled module");
  const script = path.join(consumer, "import-all.mjs");
  writeFileSync(
    script,
    `// Written by dev/check-packages.ts.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const packages = ${JSON.stringify(packages.map((pkg) => pkg.name))};
// The first module that failed with each error, and how many more did: one missing dependency
// breaks every module that imports it.
const failures = new Map();
const fail = (what, error) => {
  const seen = failures.get(error.message);
  if (seen) seen.more++;
  else failures.set(error.message, { what, more: 0 });
};
let count = 0;
for (const name of packages) {
  const dir = path.join(import.meta.dirname, "node_modules", name);
  const manifest = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  for (const key of Object.keys(manifest.exports ?? {})) {
    const specifier = key === "." ? name : name + key.slice(1);
    try {
      if (key.endsWith(".json")) import.meta.resolve(specifier);
      else await import(specifier);
      count++;
    } catch (error) {
      fail(specifier, error);
    }
  }
  // Every compiled module but the command entry points, which run when imported (bin/ files and
  // main.js); the bins are run separately.
  const dist = path.join(dir, "dist");
  const modules = readdirSync(dist, { recursive: true })
    .map(String)
    .filter((file) => file.endsWith(".js"))
    .filter((file) => !file.split(path.sep).includes("bin") && path.basename(file) !== "main.js");
  for (const file of modules) {
    try {
      await import(pathToFileURL(path.join(dist, file)).href);
      count++;
    } catch (error) {
      fail(name + "/dist/" + file, error);
    }
  }
}
if (failures.size > 0) {
  for (const [message, { what, more }] of failures) {
    console.error(what + (more > 0 ? " (and " + more + " more)" : "") + ": " + message);
  }
  process.exit(1);
}
console.log(count + " imports");
`,
  );
  const result = run(process.execPath, [script], consumer);
  if (result.status !== 0) {
    problem(
      `Importing the installed packages failed:\n${indent(`${result.stdout}${result.stderr}`.trim())}\nFix: "Cannot find package" means a package uses a dependency it does not declare: add it to that package's "dependencies" (or "peerDependencies" for aws-cdk-lib, constructs and Nx). ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING means an export or import points at .ts: point "publishConfig.exports" at dist/.`,
    );
  } else {
    log(result.stdout.trim());
  }
}

function checkBins(packages: LaunchwayPackage[], consumer: string): void {
  const bins = packages.flatMap((pkg) => Object.keys(pkg.manifest?.bin ?? {}));
  log(`running ${bins.length} bins with --help`);
  for (const bin of bins) {
    const result = run(path.join(consumer, "node_modules", ".bin", bin), ["--help"], consumer);
    if (result.error !== undefined || result.status !== 0 || !/usage/i.test(result.stdout)) {
      problem(
        `\`${bin} --help\` ${
          result.error ? `could not run (${result.error.message})` : `exited ${result.status}`
        } without printing its usage:\n${indent(`${result.stdout}${result.stderr}`.trim())}\nFix: the bin must print its usage and exit 0 on --help, before it needs a repository or AWS.`,
      );
    }
  }

  // A command through a bin, end to end: the bin runs the compiled script it dispatches to.
  const graph = path.join(consumer, "graph.json");
  writeFileSync(
    graph,
    JSON.stringify({
      graph: {
        nodes: { "demo-infra": {}, "demo-lib": {} },
        dependencies: { "demo-infra": [{ target: "demo-lib" }, { target: "npm:aws-cdk-lib" }] },
      },
    }),
  );
  const result = run(
    path.join(consumer, "node_modules", ".bin", "launchway-pipeline"),
    ["unit-projects", graph, "demo-infra"],
    consumer,
  );
  if (result.status !== 0 || result.stdout.trim() !== "demo-infra,demo-lib") {
    problem(
      `\`launchway-pipeline unit-projects\` printed "${result.stdout.trim()}" (exit ${result.status}) instead of "demo-infra,demo-lib":\n${indent(result.stderr.trim())}\nFix: the bin must run the compiled scripts/unit-projects.js of @launchway/pipelines.`,
    );
  }

  // The Build step copies the deploy steps' scripts into its output, where plain `node` runs them.
  const output = path.join(consumer, "pipeline-output");
  const copy = run(
    path.join(consumer, "node_modules", ".bin", "launchway-pipeline"),
    ["copy-steps", output],
    consumer,
  );
  if (copy.status !== 0) {
    problem(
      `\`launchway-pipeline copy-steps\` exited ${copy.status}:\n${indent(`${copy.stdout}${copy.stderr}`.trim())}\nFix: @launchway/pipelines must ship scripts/stacks-for.ts and scripts/change-sets.ts, and copy-steps must find them from dist/scripts/.`,
    );
    return;
  }
  writeFileSync(path.join(output, "package.json"), '{ "type": "module" }\n');
  const name = run(
    "node",
    ["change-sets.ts", "name", "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0", "7"],
    output,
  );
  if (name.status !== 0 || name.stdout.trim() === "") {
    problem(
      `\`node change-sets.ts name\` in the copied build output exited ${name.status}:\n${indent(`${name.stdout}${name.stderr}`.trim())}\nFix: the step scripts must import only Node's own modules and each other, so they run on their own.`,
    );
  }
}

/** `tsc` on a consumer of every library, with the libraries' declarations checked too. */
function checkTypes(packages: LaunchwayPackage[], consumer: string): void {
  const libraries = packages.filter((pkg) => pkg.manifest?.exports?.["."] !== undefined);
  log(`type-checking a consumer of ${libraries.length} libraries`);
  const identifier = (name: string) =>
    name.replace("@launchway/", "").replace(/-(.)/g, (_, c: string) => c.toUpperCase());
  writeFileSync(
    path.join(consumer, "consumer.ts"),
    [
      "// Written by dev/check-packages.ts: every library's exports, as a consumer sees them.",
      ...libraries.map((pkg) => `import * as ${identifier(pkg.name)} from "${pkg.name}";`),
      "",
      `export const libraries = [${libraries.map((pkg) => identifier(pkg.name)).join(", ")}] as const;`,
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(consumer, "tsconfig.check.json"),
    `${JSON.stringify(
      {
        compilerOptions: {
          module: "nodenext",
          moduleResolution: "nodenext",
          target: "es2024",
          lib: ["es2024"],
          strict: true,
          noEmit: true,
          skipLibCheck: false,
          types: ["node"],
        },
        files: ["consumer.ts"],
      },
      null,
      2,
    )}\n`,
  );
  const result = run(
    path.join(consumer, "node_modules", ".bin", "tsc"),
    ["-p", "tsconfig.check.json"],
    consumer,
  );
  if (result.status !== 0) {
    problem(
      `Type-checking a consumer of the packages failed:\n${indent(`${result.stdout}${result.stderr}`.trim())}\nFix: an error in a package's .d.ts usually means a type comes from a dependency the package does not declare, or "types" points at a missing file.`,
    );
  }
}

/** A generator of the installed @launchway/nx, through Nx, as `launchway new` runs it. */
function checkGenerators(consumer: string): void {
  log("running `launchway new domain demo --dry-run` with the installed @launchway/nx");
  const result = run(
    path.join(consumer, "node_modules", ".bin", "launchway"),
    ["new", "domain", "demo", "--owners", "@example/platform", "--dry-run"],
    consumer,
    { NX_DAEMON: "false", NX_NO_CLOUD: "true", NX_SKIP_NX_CACHE: "true" },
  );
  const output = `${result.stdout}${result.stderr}`;
  if (result.status !== 0 || !output.includes("domains/demo/infra/package.json")) {
    problem(
      `The domain generator did not run from the installed @launchway/nx (exit ${result.status}):\n${indent(output.trim())}\nFix: generators.json must point at the compiled generators (./dist/<generator>/generator) and their schema.json, and the build must copy src/<generator>/files and schema.json into dist/.`,
    );
  }
}

/**
 * The installed create-launchway, end to end up to the point where it would write: a dry run from
 * an answers file. The answers carry the GitHub IDs and the sign-in check is skipped, so it calls
 * neither gh nor aws; the AWS config file is an empty one in the work folder.
 */
function checkCreate(consumer: string): void {
  log("running `create-launchway --dry-run` from an answers file");
  const answers = path.join(consumer, "create-answers.json");
  writeFileSync(
    answers,
    `${JSON.stringify(
      {
        name: "demo-platform",
        region: "us-east-1",
        github: { owner: "example-org", repo: "demo-platform", ids: { owner: 1, repo: 2 } },
        devops: { alertEmail: "aws-alerts@example.com" },
        environments: [
          { name: "staging", alertEmail: "aws-alerts@example.com" },
          { name: "prod", alertEmail: "aws-alerts@example.com" },
        ],
        codeowners: ["@example-org/platform"],
      },
      null,
      2,
    )}\n`,
  );
  const awsConfig = path.join(consumer, "aws-config");
  writeFileSync(awsConfig, "");
  const result = run(
    path.join(consumer, "node_modules", ".bin", "create-launchway"),
    ["--answers", answers, "--skip-sign-in-check", "--dry-run"],
    consumer,
    { AWS_CONFIG_FILE: awsConfig },
  );
  const output = `${result.stdout}${result.stderr}`;
  if (
    result.status !== 0 ||
    !output.includes("Dry run: nothing was written.") ||
    !output.includes("@launchway/nx:preset") ||
    existsSync(path.join(consumer, "demo-platform"))
  ) {
    problem(
      `\`create-launchway --dry-run\` did not run from the installed package (exit ${result.status}):\n${indent(output.trim())}\nFix: create-launchway must run from its compiled dist/ with only its declared dependencies, and a dry run must write nothing.`,
    );
  }
}

function main(): number {
  const keep = process.argv.includes("--keep");
  // Before any work: a release without its private values stops here.
  let repository: string;
  let rules: ScanRules;
  try {
    repository = launchwayRepository();
    rules = scanRules(repository, requiresPrivateValues(process.argv), process.env, log);
  } catch (error) {
    if (!(error instanceof CheckFailure)) throw error;
    console.error(`\n${NAME}: ${error.message}`);
    return 1;
  }
  const work = mkdtempSync(path.join(tmpdir(), "launchway-packages-"));
  let passed = false;
  try {
    const packages = findPackages();
    buildAndPack(packages, work);
    for (const pkg of packages) checkTarball(pkg, repository, rules);
    checkMigrations(packages);
    const consumer = createConsumer(packages, work);
    checkImports(packages, consumer);
    checkBins(packages, consumer);
    checkTypes(packages, consumer);
    checkGenerators(consumer);
    checkCreate(consumer);

    if (problems.length > 0) {
      console.error(`\n${NAME}: ${problems.length} problem(s):\n`);
      for (const text of problems) console.error(`- ${text}\n`);
      console.error(`The tarballs and the test project are kept in ${work}.`);
      return 1;
    }
    for (const pkg of packages) {
      const size = readFileSync(pkg.tarball as string).length;
      log(
        `ok ${pkg.name}: ${(pkg.files ?? []).length} files, ${(size / 1024).toFixed(1)} kB packed`,
      );
    }
    log(`${packages.length} packages install and work outside this repository.`);
    passed = true;
    return 0;
  } catch (error) {
    if (!(error instanceof CheckFailure)) throw error;
    console.error(`\n${NAME}: ${error.message}\nThe work folder is kept in ${work}.`);
    return 1;
  } finally {
    if (passed && !keep) rmSync(work, { recursive: true, force: true });
    else if (passed) log(`the work folder is kept in ${work}.`);
  }
}

if (import.meta.main) {
  process.exitCode = main();
}
