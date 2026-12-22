/** Helpers the scenarios share. */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { readCatalog } from "../../check-packages.ts";
import { assert, type Context, Failure } from "../lib.ts";

export function writeJson(file: string, value: unknown): void {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

export function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

/**
 * pnpm-workspace.yaml of a test project: the supply-chain rules a repository created with
 * Launchway has (new versions wait 3 days, strictly), with Launchway's own packages excluded
 * so a version can be used the moment it is published.
 */
export function workspaceYaml(extra: readonly string[] = []): string {
  return [
    "minimumReleaseAge: 4320",
    "minimumReleaseAgeStrict: true",
    "minimumReleaseAgeExclude:",
    '  - "@launchway/*"',
    "  - create-launchway",
    "allowBuilds:",
    "  esbuild: false",
    "  nx: false",
    ...extra,
    "",
  ].join("\n");
}

/** A version from this repository's catalog, for a peer a test project installs. */
export function catalogVersion(ctx: Context, name: string): string {
  const version = ctx.catalog.get(name);
  if (version === undefined) {
    throw new Failure(`pnpm-workspace.yaml has no catalog entry for ${name}.`);
  }
  return version;
}

/** Fake values for create-launchway: example.net emails, account IDs no one owns. */
export const ACCOUNTS = {
  devops: "111111111111",
  staging: "222222222222",
  prod: "333333333333",
} as const;

/**
 * Every create-launchway flag for a repository with staging and prod, so it asks nothing and
 * never signs in to AWS.
 */
export function createFlags(): string[] {
  return [
    "--environments",
    "staging,prod",
    "--devops-account",
    ACCOUNTS.devops,
    "--account",
    `staging=${ACCOUNTS.staging}`,
    "--account",
    `prod=${ACCOUNTS.prod}`,
    "--region",
    "us-east-1",
    "--github",
    "example-org/e2e-repo",
    "--codeowner",
    "@example-org/platform",
    "--alert-email",
    "alerts@example.net",
    "--skip-sign-in-check",
  ];
}

/** `npx create-launchway@<version> <name> …`, as a person would run it, pinned to this run. */
export function npxCreate(ctx: Context, name: string, args: readonly string[]): string[] {
  return ["--yes", `create-launchway@${ctx.version}`, name, ...args];
}

/**
 * Stages every file of `repo` (making it a git repository first if it is not one), so that
 * `unstagedChanges` afterwards shows exactly what a later command wrote. Nothing is committed.
 */
export async function stageAll(ctx: Context, repo: string): Promise<void> {
  if (!existsSync(path.join(repo, ".git"))) {
    await ctx.run("git", ["init", "--quiet"], { cwd: repo });
  }
  await ctx.run("git", ["add", "--all"], { cwd: repo });
}

/** Changes in the working tree that are not staged: what was written since `stageAll`. */
export async function unstagedChanges(ctx: Context, repo: string): Promise<string[]> {
  const output = await ctx.run("git", ["status", "--porcelain", "--untracked-files=all"], {
    cwd: repo,
  });
  return output
    .split("\n")
    .filter((line) => line.length > 3)
    .filter((line) => line.startsWith("??") || line[1] !== " ");
}

/** The repository the `create` scenario made. */
export function createdRepo(ctx: Context): string {
  const repo = ctx.shared.get("create.repo");
  assert(repo !== undefined, "the `create` scenario did not leave a repository.");
  return repo;
}

/**
 * What CI does in a repository before `pnpm check` (.github/workflows/pr-checks.yml): the
 * Python environment from uv.lock. The Node dependencies are already installed.
 */
export async function prepareForCheck(ctx: Context, repo: string): Promise<void> {
  assert(
    existsSync(path.join(repo, "node_modules")),
    `${repo} has no node_modules: the dependencies were not installed.`,
  );
  if (existsSync(path.join(repo, "pyproject.toml"))) {
    await ctx.run("uv", ["sync", "--locked"], { cwd: repo });
  }
}

/** The `@launchway/*` entries of a repository's catalog (pnpm-workspace.yaml). */
export function launchwayCatalog(repo: string): Map<string, string> {
  const entries = new Map<string, string>();
  const yaml = readFileSync(path.join(repo, "pnpm-workspace.yaml"), "utf8");
  for (const [name, version] of readCatalog(yaml)) {
    if (name.startsWith("@launchway/")) entries.set(name, version.replace(/^["']|["']$/g, ""));
  }
  return entries;
}

/** Fails unless every `@launchway/*` catalog entry of `repo` is `version` (and there is one). */
export function assertCatalogAt(repo: string, version: string): void {
  const entries = launchwayCatalog(repo);
  assert(entries.size > 0, `${repo}/pnpm-workspace.yaml has no @launchway/* catalog entry.`);
  const wrong = [...entries].filter(([, value]) => value !== version);
  assert(
    wrong.length === 0,
    `catalog entries not at ${version}: ${wrong.map(([name, value]) => `${name}: ${value}`).join(", ")}`,
  );
}
