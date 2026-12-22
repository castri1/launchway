/**
 * design.md section 8, "It works if": the pipelines that start for each kind of change, run with
 * real git, Nx and uv in a temporary repository that Launchway's preset creates with the orders
 * example (from @launchway/nx's source, as `create-launchway` would but without installing).
 * Each case is one commit on top of that repository's first commit.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findRepoRoot } from "@launchway/config";
import { findDeployUnits, processRunner } from "@launchway/platform-shared";
import type { GeneratorCallback, Tree } from "@nx/devkit";
import { createTree } from "@nx/devkit/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type AffectedResult, computeAffected } from "./affected.ts";
import { git } from "./git.ts";

// Launchway's repository, where the package is developed: Nx and its plugins load from its
// node_modules, which the temporary repository links to.
const LAUNCHWAY_ROOT = findRepoRoot(import.meta.dirname);

/** The preset generator, from the source of the @launchway/nx this package declares. */
type Preset = (tree: Tree, options: { answers: string }) => Promise<GeneratorCallback>;
async function loadPreset(): Promise<Preset> {
  const nx = path.dirname(fileURLToPath(import.meta.resolve("@launchway/nx/package.json")));
  const module = (await import(path.join(nx, "src", "preset", "generator.ts"))) as {
    default: Preset;
  };
  return module.default;
}

/** Fake answers: placeholder account IDs, example.net addresses. */
const ANSWERS = {
  name: "affected-test",
  region: "us-east-1",
  github: { owner: "example-co", repo: "affected-test" },
  devops: { account: "111111111111", alertEmail: "aws-devops@example.net" },
  environments: [
    { name: "staging", account: "222222222222", alertEmail: "aws-staging@example.net" },
    { name: "prod", account: "333333333333", alertEmail: "aws-prod@example.net" },
  ],
  codeowners: ["@example-co/platform"],
  example: true,
};

/** The version the preset pins every @launchway/* package to, and the one the update raises to. */
const LAUNCHWAY_VERSION = "1.0.0";
const RAISED_VERSION = "1.1.0";

let temp: string;
let repo: string;
let base: string;
const runner = processRunner(LAUNCHWAY_ROOT);

async function inRepo(args: string[]): Promise<string> {
  return git(runner, args, repo);
}

async function commit(message: string): Promise<void> {
  await inRepo(["add", "-A"]);
  await inRepo([
    "-c",
    "user.name=launchway-test",
    "-c",
    "user.email=test@launchway.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-q",
    "-m",
    message,
  ]);
}

/**
 * A pnpm-lock.yaml as `pnpm install` writes it for the root's dependencies on Launchway's packages
 * (the other importers and packages left out: Nx reads only whether the file changed, and which
 * external packages it names). `version` is the catalog's version of every @launchway/* package.
 */
function pnpmLock(names: readonly string[], version: string): string {
  const lines = ["lockfileVersion: '9.0'", "", "settings:", "  autoInstallPeers: true"];
  lines.push("  excludeLinksFromLockfile: false", "", "catalogs:", "  default:");
  for (const name of names) {
    lines.push(`    '${name}':`, `      specifier: ${version}`, `      version: ${version}`);
  }
  lines.push("", "importers:", "", "  .:", "    devDependencies:");
  for (const name of names) {
    lines.push(`      '${name}':`, "        specifier: 'catalog:'", `        version: ${version}`);
  }
  lines.push("", "packages:", "");
  for (const name of names) {
    lines.push(
      `  '${name}@${version}':`,
      `    resolution: {integrity: sha512-${"A".repeat(86)}==}`,
    );
    lines.push("");
  }
  lines.push("snapshots:", "");
  for (const name of names) lines.push(`  '${name}@${version}': {}`, "");
  return lines.join("\n");
}

/** The @launchway/* packages the new repository's root package.json lists. */
function launchwayPackages(): string[] {
  const manifest = JSON.parse(readFileSync(path.join(repo, "package.json"), "utf8")) as {
    devDependencies: Record<string, string>;
  };
  return Object.keys(manifest.devDependencies)
    .filter((name) => name.startsWith("@launchway/"))
    .sort();
}

/**
 * Creates the repository: the preset's files with the orders example (the preset's install,
 * format and catalog steps don't run), orders-api depending on the orders contracts, a lockfile
 * for the Launchway packages, uv.lock from `uv lock`, and a first commit.
 */
async function createRepository(): Promise<void> {
  const answers = path.join(temp, "answers.json");
  writeFileSync(answers, JSON.stringify(ANSWERS));
  // What create-launchway leaves before the preset.
  const tree: Tree = createTree();
  tree.write("package.json", JSON.stringify({ name: ANSWERS.name, private: true }));
  tree.write("pnpm-workspace.yaml", "packages: []\n");
  const preset = await loadPreset();
  await preset(tree, { answers });
  for (const change of tree.listChanges()) {
    if (change.type === "DELETE" || change.content === null) continue;
    const file = path.join(repo, change.path);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, change.content);
  }
  // The example's orders-api doesn't publish OrderCreated yet. A producer depends on its contracts
  // (for the event's type), so a change to them reaches a TypeScript and a Python project.
  const api = path.join(repo, "domains/orders/projects/orders-api/app/package.json");
  const manifest = JSON.parse(readFileSync(api, "utf8")) as Record<string, Record<string, string>>;
  manifest.dependencies = { ...manifest.dependencies, "@orders/contracts": "workspace:*" };
  writeFileSync(api, `${JSON.stringify(manifest, null, 2)}\n`);

  // The preset pins Launchway's packages to its own version; a released one stands in for it.
  const workspace = path.join(repo, "pnpm-workspace.yaml");
  const yaml = readFileSync(workspace, "utf8");
  const pinned = yaml.replace(
    /^( {2}"@launchway\/[a-z-]+": ).*$/gm,
    (_line, key: string) => `${key}${LAUNCHWAY_VERSION}`,
  );
  expect(pinned).not.toBe(yaml);
  writeFileSync(workspace, pinned);
  writeFileSync(
    path.join(repo, "pnpm-lock.yaml"),
    pnpmLock(launchwayPackages(), LAUNCHWAY_VERSION),
  );

  // uv.lock, as the preset's install step writes it (from uv's cache, or PyPI).
  const lock = await runner.run("uv", ["lock", "--quiet"], { capture: true, cwd: repo });
  if (lock.status !== 0) throw new Error(`\`uv lock\` failed: ${lock.stderr.trim()}`);

  // Nx and its plugins load from Launchway's own installation.
  symlinkSync(path.join(LAUNCHWAY_ROOT, "node_modules"), path.join(repo, "node_modules"), "dir");
  await inRepo(["init", "-q", "-b", "main"]);
  writeFileSync(path.join(repo, ".git", "info", "exclude"), "node_modules\n.nx/\n.venv/\n");
  await commit("Create the repository with Launchway");
  base = await inRepo(["rev-parse", "HEAD"]);
}

/** Commits `change` on a new branch from the first commit and returns what must deploy. */
async function affectedBy(name: string, change: () => void): Promise<AffectedResult> {
  await inRepo(["checkout", "-q", "-B", name, base]);
  change();
  await commit(name);
  return computeAffected(
    { runner: processRunner(repo), repoRoot: repo, log: () => {} },
    { base, head: "HEAD" },
  );
}

function append(file: string, text: string): () => void {
  return () => {
    const absolute = path.join(repo, file);
    expect(existsSync(absolute), `${file} exists in the new repository`).toBe(true);
    writeFileSync(absolute, `${readFileSync(absolute, "utf8")}${text}`);
  };
}

/**
 * Changes pydantic's version in uv.lock, as `uv lock --upgrade-package pydantic` would: version,
 * sdist and wheel names together. pydantic comes with orders-contracts' Python models, which only
 * invoice-worker uses among the projects (the root's development tools are no project).
 */
function bumpPydantic(): void {
  const file = path.join(repo, "uv.lock");
  const lock = readFileSync(file, "utf8");
  const start = lock.indexOf('[[package]]\nname = "pydantic"\n');
  expect(start, "uv.lock locks pydantic").toBeGreaterThanOrEqual(0);
  const end = lock.indexOf("[[package]]", start + 1);
  const block = lock.slice(start, end);
  const version = /version = "([^"]+)"/.exec(block)?.[1] ?? "";
  const changed =
    lock.slice(0, start) + block.replaceAll(version, `${version}.post9`) + lock.slice(end);
  expect(changed).not.toBe(lock);
  writeFileSync(file, changed);
}

/**
 * Raises every @launchway/* package, as `pnpm launchway update` does: the catalog in
 * pnpm-workspace.yaml and the versions in pnpm-lock.yaml together.
 */
function raiseLaunchway(): void {
  const workspace = path.join(repo, "pnpm-workspace.yaml");
  writeFileSync(
    workspace,
    readFileSync(workspace, "utf8").replaceAll(`: ${LAUNCHWAY_VERSION}\n`, `: ${RAISED_VERSION}\n`),
  );
  writeFileSync(path.join(repo, "pnpm-lock.yaml"), pnpmLock(launchwayPackages(), RAISED_VERSION));
}

beforeAll(async () => {
  // A fresh Nx process each time, with its cache inside the temporary repository.
  process.env.NX_DAEMON = "false";
  process.env.NX_NO_CLOUD = "true";
  temp = mkdtempSync(path.join(tmpdir(), "launchway-release-it-"));
  repo = path.join(temp, "repo");
  mkdirSync(repo);
  await createRepository();
}, 120_000);

afterAll(() => {
  if (temp) rmSync(temp, { recursive: true, force: true });
});

describe("design.md section 8: which pipelines start", () => {
  it("a change in invoice-worker starts only invoice-worker-infra", async () => {
    const result = await affectedBy(
      "invoice-worker",
      append(
        "domains/orders/projects/invoice-worker/app/src/orders_invoice_worker/handler.py",
        "\n# changed\n",
      ),
    );
    expect(result.reason).toBe("diff");
    expect(result.units).toEqual(["invoice-worker-infra"]);
    expect(result.pipelinesFirst).toBe(false);
  });

  it("a change in orders/libs/contracts starts both orders projects", async () => {
    const result = await affectedBy(
      "contracts",
      append("domains/orders/libs/contracts/events/order-created.schema.json", "\n"),
    );
    expect(result.units).toEqual(["invoice-worker-infra", "orders-api-infra"]);
    expect(result.pipelinesFirst).toBe(false);
  });

  it("raising the @launchway/* packages starts every unit, the pipelines app first", async () => {
    const units = findDeployUnits(repo)
      .map((unit) => unit.name)
      .sort();
    expect(units).toEqual(expect.arrayContaining(["invoice-worker-infra", "orders-api-infra"]));
    const result = await affectedBy("raise-launchway", raiseLaunchway);
    expect([...result.units].sort()).toEqual(units);
    expect(result.pipelinesUnit).not.toBeNull();
    expect(result.pipelinesFirst).toBe(true);
  });

  it("a README at the root starts nothing", async () => {
    const result = await affectedBy("readme", append("README.md", "\nA change to the readme.\n"));
    expect(result.reason).toBe("diff");
    expect(result.units).toEqual([]);
    expect(result.pipelinesFirst).toBe(false);
  });

  it("a uv.lock change that only touches invoice-worker's dependencies starts only invoice-worker-infra", async () => {
    const result = await affectedBy("uv-lock", bumpPydantic);
    expect(result.pythonChanged).toContain("invoice-worker");
    expect(result.units).toEqual(["invoice-worker-infra"]);
  });

  it("uv.lock with another file: Nx decides for the other file, uv for the lockfile", async () => {
    const result = await affectedBy("uv-lock-and-api", () => {
      bumpPydantic();
      append("domains/orders/projects/orders-api/app/src/get-health.ts", "\n// changed\n")();
    });
    expect(result.pythonChanged).toContain("invoice-worker");
    expect(result.units).toEqual(["invoice-worker-infra", "orders-api-infra"]);
  });

  it("a new deploy unit makes the pipelines app go first", async () => {
    const result = await affectedBy("new-unit", () => {
      const root = path.join(repo, "domains/orders/projects/new-thing/infra");
      mkdirSync(root, { recursive: true });
      writeFileSync(
        path.join(root, "package.json"),
        `${JSON.stringify({ name: "@orders/new-thing-infra", private: true, nx: { name: "new-thing-infra", tags: ["domain:orders", "type:project"] } }, null, 2)}\n`,
      );
    });
    expect(result.addedUnits).toEqual(["new-thing-infra"]);
    expect(result.units).toContain("new-thing-infra");
    expect(result.pipelinesUnit).not.toBeNull();
    expect(result.pipelinesFirst).toBe(true);
    expect(result.units).toContain(result.pipelinesUnit);
  });
});
