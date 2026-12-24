import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readIdsFresh, spawnRun } from "./main.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A repository root whose config is a plain object: enough for loadRepoConfig. */
function repoWithIds(ids: string): string {
  const root = mkdtempSync(path.join(tmpdir(), "github-main-"));
  roots.push(root);
  writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages: []\n");
  writeFileSync(path.join(root, "nx.json"), "{}\n");
  mkdirSync(path.join(root, "platform", "config"), { recursive: true });
  writeConfig(root, ids);
  return root;
}

function writeConfig(root: string, ids: string): void {
  writeFileSync(
    path.join(root, "platform", "config", "index.ts"),
    `export const config = {
  devops: { account: "111111111111", github: { owner: "acme", repo: "acme-platform"${ids} } },
  environments: [],
  pipelines: {},
};
`,
  );
}

describe("spawnRun", () => {
  it("sends gh to github.com, whatever GH_HOST the person has set", async () => {
    const before = process.env.GH_HOST;
    process.env.GH_HOST = "ghe.example.com";
    try {
      const result = await spawnRun(tmpdir())(process.execPath, [
        "-e",
        "console.log(process.env.GH_HOST, process.env.GH_PROMPT_DISABLED)",
      ]);
      expect(result).toMatchObject({ status: 0, stdout: "github.com 1\n" });
    } finally {
      if (before === undefined) delete process.env.GH_HOST;
      else process.env.GH_HOST = before;
    }
  });
});

describe("readIdsFresh", () => {
  it("loads the config again each time, so it sees what step 2 just wrote", async () => {
    const root = repoWithIds("");
    const readIds = readIdsFresh(root);
    expect(await readIds()).toBeUndefined();
    writeConfig(root, ", ids: { owner: 1111, repo: 2222 }");
    expect(await readIds()).toEqual({ owner: 1111, repo: 2222 });
  });

  it("fails when the config doesn't load or its IDs aren't numbers", async () => {
    const root = repoWithIds(', ids: { owner: "1111", repo: 2222 }');
    await expect(readIdsFresh(root)()).rejects.toThrow("isn't { owner: <number>, repo: <number> }");
    writeFileSync(path.join(root, "platform", "config", "index.ts"), "export const config = {");
    await expect(readIdsFresh(root)()).rejects.toThrow();
  });
});
