// Launchway's design and decision records, as new repositories get them in docs/launchway/.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { docsReader, fromDocs, launchwayDecisions } from "./docs.ts";

const ROOT = path.resolve(import.meta.dirname, "../../../..");
const own = (file: string) => readFileSync(path.join(ROOT, file), "utf8");
const reader = docsReader(ROOT);
const files = fromDocs(reader);

describe("Launchway's documents in new repositories", () => {
  it("copy every decision record after 0001 unchanged, with an index", () => {
    const records = launchwayDecisions(reader);
    expect(records).toEqual(expect.arrayContaining(["0005-packages.md", "0008-preset.md"]));
    expect(records).not.toContain("0001-record-architecture-decisions.md");
    for (const record of records) {
      expect(files[`docs/launchway/decisions/${record}`]).toBe(own(`docs/decisions/${record}`));
    }
    expect(files["docs/launchway/decisions/README.md"]).toContain("| [0005](0005-packages.md) |");
  });

  it("copy the design unchanged: it is written for any Launchway repository", () => {
    const design = files["docs/launchway/design.md"] as string;
    expect(design).toBe(own("docs/design.md"));
    expect(design).toContain("## 8. The example");
    expect(design).toContain("npx create-launchway --example");
  });

  it("keep the design's links working from docs/launchway/", () => {
    const design = files["docs/launchway/design.md"] as string;
    const targets = [...design.matchAll(/\]\(([^)\s]+)\)/g)]
      .map((match) => (match[1] as string).replace(/#.*$/, ""))
      .filter((target) => target !== "" && !/^[a-z]+:/i.test(target));
    expect(targets.length).toBeGreaterThan(0);
    for (const target of targets) {
      expect(Object.keys(files), `design.md links to ${target}`).toContain(
        path.posix.normalize(path.posix.join("docs/launchway", target)),
      );
    }
  });

  it("are only these: everything else a new repository gets is in files/", () => {
    for (const file of Object.keys(files)) {
      expect(file).toMatch(/^docs\/launchway\/(design\.md|decisions\/[^/]+\.md)$/);
    }
  });
});

describe("the build", () => {
  it("reads nothing outside packages/nx but docs/, tsconfig.base.json and its own scripts", () => {
    const manifest = JSON.parse(own("packages/nx/package.json"));
    const build = manifest.nx.targets.build;
    const outside = (build.inputs as string[]).filter((input) =>
      input.startsWith("{workspaceRoot}/"),
    );
    expect(outside.sort()).toEqual(
      [
        "{workspaceRoot}/tsconfig.base.json",
        "{workspaceRoot}/dev/copy-assets.ts",
        "{workspaceRoot}/dev/preset-reference.ts",
        "{workspaceRoot}/docs/design.md",
        "{workspaceRoot}/docs/decisions/*.md",
      ].sort(),
    );
    expect(build.command).toContain("node ../../dev/copy-assets.ts");
    expect(build.command).toContain("node ../../dev/preset-reference.ts");
  });
});
