import type { Tree } from "@nx/devkit";
import { createTree } from "@nx/devkit/testing";
import { beforeEach, describe, expect, it } from "vitest";
import { readTemplates } from "../../preset/templates.ts";
import { MANUAL_STEP_PREFIX } from "../helpers.ts";
import addPythonLibraries from "./add-python-libraries.ts";

const templates = readTemplates();
/** The root pyproject.toml as the preset of 0.1.0 wrote it, with one Python project added. */
const PYPROJECT_0_1 = `[tool.uv.workspace]
# Listed one by one: uv rejects a glob that matches a folder without pyproject.toml.
members = [
  "domains/orders/libs/contracts/python",
]

[tool.ruff.lint.isort]
known-first-party = ["orders_*"]
`;

const libraryFiles = [...templates.keys()].filter((file) => file.startsWith("libs/py/"));

describe("0.2.0 add-python-libraries", () => {
  let tree: Tree;
  beforeEach(() => {
    tree = createTree();
    tree.write("pyproject.toml", PYPROJECT_0_1);
  });

  it("writes both libraries from the preset's templates and adds them to the uv workspace", () => {
    expect(addPythonLibraries(tree)).toEqual([]);
    expect(libraryFiles.length).toBeGreaterThan(0);
    for (const file of libraryFiles)
      expect(tree.read(file, "utf-8"), file).toBe(templates.get(file));
    expect(tree.read("pyproject.toml", "utf-8")).toBe(`[tool.uv.workspace]
# Listed one by one: uv rejects a glob that matches a folder without pyproject.toml.
members = [
  "domains/orders/libs/contracts/python",
  "libs/py/common",
  "libs/py/flags",
]

[tool.ruff.lint.isort]
known-first-party = ["orders_*", "launchway_*"]
`);
  });

  it("changes nothing the second time", () => {
    addPythonLibraries(tree);
    const before = tree.listChanges().map((c) => [c.path, c.content?.toString()]);
    expect(addPythonLibraries(tree)).toEqual([]);
    expect(tree.listChanges().map((c) => [c.path, c.content?.toString()])).toEqual(before);
  });

  it("leaves a library the repository already has as it is", () => {
    tree.write("libs/py/flags/pyproject.toml", '[project]\nname = "launchway-flags"\n');
    tree.write("libs/py/flags/src/launchway_flags/__init__.py", "# our own\n");
    expect(addPythonLibraries(tree)).toEqual([]);
    expect(tree.read("libs/py/flags/src/launchway_flags/__init__.py", "utf-8")).toBe("# our own\n");
    expect(tree.exists("libs/py/flags/tests/test_reader.py")).toBe(false);
    expect(tree.exists("libs/py/common/tests/test_naming.py")).toBe(true);
  });

  it("returns manual steps when pyproject.toml has no members or first-party list", () => {
    tree.write("pyproject.toml", "[tool.ruff]\nline-length = 100\n");
    const steps = addPythonLibraries(tree);
    expect(steps).toHaveLength(2);
    expect(steps.every((step) => step.startsWith(MANUAL_STEP_PREFIX))).toBe(true);
    expect(steps[0]).toMatch(/libs\/py\/common.*libs\/py\/flags.*uv lock/);
    expect(tree.read("pyproject.toml", "utf-8")).toBe("[tool.ruff]\nline-length = 100\n");
  });
});
