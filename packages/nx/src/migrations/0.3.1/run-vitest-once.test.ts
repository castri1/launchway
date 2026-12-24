import type { Tree } from "@nx/devkit";
import { createTree } from "@nx/devkit/testing";
import { beforeEach, describe, expect, it } from "vitest";
import { readTemplates } from "../../preset/templates.ts";
import { MANUAL_STEP_PREFIX } from "../helpers.ts";
import runVitestOnce, { NX_JSON } from "./run-vitest-once.ts";

/** nx.json as the preset writes it from 0.3.1 on. */
const NX_JSON_NOW = readTemplates().get(NX_JSON) as string;
const ADDED = ',\n        "testMode": "run"';
/** nx.json as the preset of 0.1.0 to 0.3.0 wrote it: the same without the option. */
const NX_JSON_0_3 = NX_JSON_NOW.replace(ADDED, "");

/** A minimal nx.json around one @nx/vitest entry, written as `entry`. */
const withEntry = (entry: string) =>
  `{\n  "plugins": [\n    "@nx/js/typescript",\n${entry},\n    {\n      "plugin": "@nxlv/python",\n      "options": { "packageManager": "uv" }\n    }\n  ]\n}\n`;

describe("0.3.1 run-vitest-once", () => {
  let tree: Tree;
  beforeEach(() => {
    tree = createTree();
    tree.write(NX_JSON, NX_JSON_0_3);
  });

  it("the preset makes the @nx/vitest plugin infer `vitest run`", () => {
    const plugins = (JSON.parse(NX_JSON_NOW) as { plugins: unknown[] }).plugins;
    expect(plugins).toContainEqual({
      plugin: "@nx/vitest",
      options: { testTargetName: "test", testMode: "run" },
    });
    expect(NX_JSON_0_3).not.toBe(NX_JSON_NOW);
    expect(NX_JSON_0_3).not.toContain("testMode");
  });

  it("turns nx.json as the preset of 0.1.0 to 0.3.0 wrote it into the preset's of now", () => {
    expect(runVitestOnce(tree)).toEqual([]);
    expect(tree.read(NX_JSON, "utf-8")).toBe(NX_JSON_NOW);
  });

  it("changes nothing the second time", () => {
    runVitestOnce(tree);
    const before = tree.read(NX_JSON, "utf-8");
    expect(runVitestOnce(tree)).toEqual([]);
    expect(tree.read(NX_JSON, "utf-8")).toBe(before);
  });

  it("keeps the rest of the file as the repository wrote it, other plugins included", () => {
    const text = withEntry(
      '    {\n      "plugin": "@nx/vitest",\n      "options": {\n        "testTargetName": "unit",\n        "ciTargetName": "unit-ci"\n      }\n    }',
    );
    tree.write(NX_JSON, text);
    expect(runVitestOnce(tree)).toEqual([]);
    expect(tree.read(NX_JSON, "utf-8")).toBe(
      text.replace('"unit-ci"', '"unit-ci",\n        "testMode": "run"'),
    );
  });

  it("adds options to an entry that has none", () => {
    tree.write(NX_JSON, withEntry('    {\n      "plugin": "@nx/vitest"\n    }'));
    expect(runVitestOnce(tree)).toEqual([]);
    expect(tree.read(NX_JSON, "utf-8")).toBe(
      withEntry(
        '    {\n      "plugin": "@nx/vitest",\n      "options": {\n        "testMode": "run"\n      }\n    }',
      ),
    );
  });

  it("adds the option to options on one line, and to empty options", () => {
    tree.write(
      NX_JSON,
      withEntry('    { "plugin": "@nx/vitest", "options": { "testTargetName": "test" } }'),
    );
    expect(runVitestOnce(tree)).toEqual([]);
    expect(tree.read(NX_JSON, "utf-8")).toBe(
      withEntry(
        '    { "plugin": "@nx/vitest", "options": { "testTargetName": "test", "testMode": "run" } }',
      ),
    );

    tree.write(NX_JSON, withEntry('    { "plugin": "@nx/vitest", "options": {} }'));
    expect(runVitestOnce(tree)).toEqual([]);
    expect(tree.read(NX_JSON, "utf-8")).toBe(
      withEntry('    { "plugin": "@nx/vitest", "options": { "testMode": "run" } }'),
    );
  });

  it("does nothing without the @nx/vitest plugin, or when it already runs once", () => {
    const without = '{\n  "plugins": ["@nx/js/typescript"]\n}\n';
    tree.write(NX_JSON, without);
    expect(runVitestOnce(tree)).toEqual([]);
    expect(tree.read(NX_JSON, "utf-8")).toBe(without);

    const already = withEntry('    { "plugin": "@nx/vitest", "options": { "testMode": "run" } }');
    tree.write(NX_JSON, already);
    expect(runVitestOnce(tree)).toEqual([]);
    expect(tree.read(NX_JSON, "utf-8")).toBe(already);
  });

  it.each([
    [
      "a testMode the repository chose",
      withEntry('    { "plugin": "@nx/vitest", "options": { "testMode": "watch" } }'),
      /"testMode": "watch".*left as it is/,
    ],
    ["the plugin by its name only", withEntry('    "@nx/vitest"'), /by its name only/],
    [
      "the plugin twice",
      withEntry(
        '    { "plugin": "@nx/vitest", "include": ["a/**"] },\n    { "plugin": "@nx/vitest", "include": ["b/**"] }',
      ),
      /2 times/,
    ],
    [
      "options before the plugin's name",
      withEntry('    { "options": { "testTargetName": "test" }, "plugin": "@nx/vitest" }'),
      /not in the shape Launchway wrote/,
    ],
    [
      "options that are not an object",
      withEntry('    { "plugin": "@nx/vitest", "options": "test" }'),
      /not an object/,
    ],
    [
      "comments (not plain JSON)",
      NX_JSON_0_3.replace('"plugins": [', '// Nx plugins\n  "plugins": ['),
      /not plain JSON/,
    ],
  ])("changes nothing and returns a manual step for %s", (_case, text, message) => {
    tree.write(NX_JSON, text);
    const steps = runVitestOnce(tree);
    expect(steps).toHaveLength(1);
    expect(steps[0]?.startsWith(MANUAL_STEP_PREFIX)).toBe(true);
    expect(steps[0]).toMatch(message);
    expect(steps[0]).not.toContain("\n");
    expect(tree.read(NX_JSON, "utf-8")).toBe(text);
  });

  it("returns a manual step when nx.json is missing", () => {
    tree.delete(NX_JSON);
    const steps = runVitestOnce(tree);
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatch(/nx\.json is missing.*"testMode": "run"/);
    expect(tree.exists(NX_JSON)).toBe(false);
  });
});
