import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { findRepoRoot, loadRepoConfig, REPO_CONFIG_FILE } from "./repo.ts";

const scratch = mkdtempSync(path.join(tmpdir(), "launchway-config-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** A folder with the root markers, and optionally a platform/config/index.ts. */
function repo(name: string, configSource?: string): string {
  const root = path.join(scratch, name);
  mkdirSync(path.join(root, "platform", "config"), { recursive: true });
  writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages: []\n");
  writeFileSync(path.join(root, "nx.json"), "{}\n");
  if (configSource !== undefined) writeFileSync(path.join(root, REPO_CONFIG_FILE), configSource);
  return root;
}

describe("findRepoRoot", () => {
  it("finds the nearest folder with pnpm-workspace.yaml and nx.json, from itself or below", () => {
    const root = repo("found");
    const deep = path.join(root, "domains", "orders", "projects");
    mkdirSync(deep, { recursive: true });
    expect(findRepoRoot(root)).toBe(root);
    expect(findRepoRoot(deep)).toBe(root);
  });

  it("needs both markers", () => {
    const outer = repo("outer");
    const inner = path.join(outer, "inner");
    mkdirSync(inner);
    writeFileSync(path.join(inner, "nx.json"), "{}\n");
    expect(findRepoRoot(inner)).toBe(outer);
  });

  it("throws outside a repository", () => {
    const lone = mkdtempSync(path.join(tmpdir(), "launchway-none-"));
    try {
      expect(() => findRepoRoot(lone)).toThrow(/is not inside a Launchway repository/);
    } finally {
      rmSync(lone, { recursive: true, force: true });
    }
  });
});

describe("loadRepoConfig", () => {
  it("returns the config that platform/config/index.ts exports", async () => {
    const root = repo(
      "with-config",
      'export const config = { devops: { account: "100000000001" }, environments: [], pipelines: { compute: {} } };\n',
    );
    await expect(loadRepoConfig(root)).resolves.toEqual({
      devops: { account: "100000000001" },
      environments: [],
      pipelines: { compute: {} },
    });
  });

  it("throws when the file is missing or exports no config", async () => {
    await expect(loadRepoConfig(repo("missing"))).rejects.toThrow(
      /platform\/config\/index\.ts is missing/,
    );
    await expect(loadRepoConfig(repo("no-export", "export const devops = {};\n"))).rejects.toThrow(
      /must export `config`/,
    );
  });
});
