import type { Tree } from "@nx/devkit";
import { createTree } from "@nx/devkit/testing";
import { beforeEach, describe, expect, it } from "vitest";
import {
  ensureCatalogEntry,
  ensureFile,
  ensureJsonValue,
  ensureLine,
  ensureTableRow,
  MANUAL_STEP_PREFIX,
  manualStep,
  manualSteps,
  tableCells,
} from "./helpers.ts";

const AGENTS = `# AGENTS.md

## Commands

| Command | What it does |
|---|---|
| \`pnpm check\` | Everything |
| \`pnpm lint\` | Biome and Ruff |

## Hard rules

| Rule | Why |
|---|---|
| Never deploy | Pipelines do |
`;

const WORKSPACE = `packages:
  - packages/*

# Every version lives here.
catalog:
  # Launchway's own packages.
  "@launchway/nx": 0.1.0
  # Nx and its plugins.
  "@nx/devkit": 24.1.1
  nx: 24.1.1
  # Comes last.
  zod: 4.6.7

saveExact: true
`;

/** Runs `change` twice: the second run must change nothing and return the same result. */
function twice<T>(tree: Tree, change: () => T): T {
  const first = change();
  const files = tree.listChanges().map((file) => [file.path, file.content?.toString()]);
  expect(change()).toEqual(first);
  expect(tree.listChanges().map((file) => [file.path, file.content?.toString()])).toEqual(files);
  return first;
}

let tree: Tree;
beforeEach(() => {
  tree = createTree();
});

describe("manual steps", () => {
  it("are one line with the marker launchway update looks for", () => {
    expect(manualStep("Run this\n  then that.")).toBe(`${MANUAL_STEP_PREFIX} Run this then that.`);
  });

  it("collects only the steps", () => {
    expect(manualSteps(undefined, "a", undefined, "b")).toEqual(["a", "b"]);
  });
});

describe("ensureFile", () => {
  it("creates a missing file once", () => {
    expect(twice(tree, () => ensureFile(tree, ".launchway/x.txt", "x\n"))).toBeUndefined();
    expect(tree.read(".launchway/x.txt", "utf-8")).toBe("x\n");
  });

  it("keeps the repository's own version and asks to merge", () => {
    tree.write("a.txt", "theirs\n");
    const step = twice(tree, () =>
      ensureFile(tree, "a.txt", "ours\n", { reference: "@launchway/nx/files/a.txt" }),
    );
    expect(step).toMatch(/^Manual step: a\.txt already exists .*@launchway\/nx\/files\/a\.txt/);
    expect(tree.read("a.txt", "utf-8")).toBe("theirs\n");
  });
});

describe("ensureLine", () => {
  it("adds a line once, before the final newline", () => {
    tree.write(".gitignore", "node_modules\ndist\n");
    expect(twice(tree, () => ensureLine(tree, ".gitignore", ".launchway/cache"))).toBeUndefined();
    expect(tree.read(".gitignore", "utf-8")).toBe("node_modules\ndist\n.launchway/cache\n");
  });

  it("adds it after an anchor line", () => {
    tree.write(".gitignore", "node_modules\ndist\n");
    twice(tree, () => ensureLine(tree, ".gitignore", "out-tsc", { after: "node_modules" }));
    expect(tree.read(".gitignore", "utf-8")).toBe("node_modules\nout-tsc\ndist\n");
  });

  it("asks for a missing file unless told to create it", () => {
    expect(ensureLine(tree, ".gitignore", "x")).toMatch(/^Manual step: \.gitignore is missing/);
    expect(tree.exists(".gitignore")).toBe(false);
    twice(tree, () => ensureLine(tree, ".gitignore", "x", { create: true }));
    expect(tree.read(".gitignore", "utf-8")).toBe("x\n");
  });
});

describe("ensureTableRow", () => {
  beforeEach(() => tree.write("AGENTS.md", AGENTS));

  it("splits cells, keeping escaped pipes", () => {
    expect(tableCells("| `a \\| b` | c |")).toEqual(["`a \\| b`", "c"]);
  });

  it("appends a row to the table under the heading, once", () => {
    const row = "| `pnpm launchway update` | Brings a new Launchway version |";
    expect(twice(tree, () => ensureTableRow(tree, "AGENTS.md", "Commands", row))).toBeUndefined();
    expect(tree.read("AGENTS.md", "utf-8")).toBe(
      AGENTS.replace(
        "| `pnpm lint` | Biome and Ruff |\n",
        `| \`pnpm lint\` | Biome and Ruff |\n${row}\n`,
      ),
    );
  });

  it("puts the row after a given row", () => {
    const row = "| `pnpm format` | Rewrites files |";
    twice(tree, () =>
      ensureTableRow(tree, "AGENTS.md", "Commands", row, { after: "`pnpm check`" }),
    );
    expect(tree.read("AGENTS.md", "utf-8")).toContain(
      "| `pnpm check` | Everything |\n| `pnpm format` | Rewrites files |\n| `pnpm lint` |",
    );
  });

  it("keeps a row with the same first cell, even reworded", () => {
    const step = ensureTableRow(tree, "AGENTS.md", "Commands", "| `pnpm lint` | Lints |");
    expect(step).toBeUndefined();
    expect(
      tree
        .listChanges()
        .find((file) => file.path === "AGENTS.md")
        ?.content?.toString(),
    ).toBe(AGENTS);
  });

  it("only looks at the table of its own section", () => {
    twice(tree, () =>
      ensureTableRow(tree, "AGENTS.md", "Hard rules", "| Never push | People do |"),
    );
    expect(tree.read("AGENTS.md", "utf-8")).toMatch(
      /\| Never deploy \| Pipelines do \|\n\| Never push/,
    );
  });

  it("returns a manual step and changes nothing when the anchor is missing", () => {
    const row = "| `x` | y |";
    expect(ensureTableRow(tree, "AGENTS.md", "Tools", row)).toBe(
      manualStep(
        `AGENTS.md has no heading "Tools", so the update could not add this row to the table under "Tools" in AGENTS.md by hand: ${row}`,
      ),
    );
    expect(ensureTableRow(tree, "MISSING.md", "Commands", row)).toMatch(
      /^Manual step: MISSING\.md is missing/,
    );
    tree.write("NOTABLE.md", "## Commands\n\nNo table here.\n\n## Next\n\n| a | b |\n|---|---|\n");
    expect(ensureTableRow(tree, "NOTABLE.md", "Commands", row)).toMatch(
      /^Manual step: NOTABLE\.md has no table under "Commands"/,
    );
    expect(ensureTableRow(tree, "AGENTS.md", "Commands", "| a | b | c |")).toMatch(
      /has 2 columns, not 3/,
    );
    expect(tree.read("AGENTS.md", "utf-8")).toBe(AGENTS);
    expect(tree.read("NOTABLE.md", "utf-8")).toContain("No table here.");
  });
});

describe("ensureJsonValue", () => {
  beforeEach(() =>
    tree.write("nx.json", '{\n  "namedInputs": { "default": ["{projectRoot}/**/*"] }\n}\n'),
  );

  it("sets a value, creating the objects on the way, once", () => {
    const set = () =>
      ensureJsonValue(tree, "nx.json", ["targetDefaults", "@launchway/x:build", "cache"], true);
    expect(twice(tree, set)).toBeUndefined();
    expect(JSON.parse(tree.read("nx.json", "utf-8") as string)).toEqual({
      namedInputs: { default: ["{projectRoot}/**/*"] },
      targetDefaults: { "@launchway/x:build": { cache: true } },
    });
  });

  it("keeps another value unless told to replace it", () => {
    const path = ["namedInputs", "default"];
    expect(ensureJsonValue(tree, "nx.json", path, ["x"])).toMatch(
      /^Manual step: namedInputs\.default in nx\.json is \["\{projectRoot\}\/\*\*\/\*"\]; Launchway now expects \["x"\]/,
    );
    expect(
      twice(tree, () => ensureJsonValue(tree, "nx.json", path, ["x"], { replace: true })),
    ).toBe(undefined);
    expect(JSON.parse(tree.read("nx.json", "utf-8") as string).namedInputs.default).toEqual(["x"]);
  });

  it("returns a manual step for a missing file, a non-object on the way, or JSON with comments", () => {
    expect(ensureJsonValue(tree, "missing.json", ["a"], 1)).toMatch(
      /^Manual step: missing\.json is missing/,
    );
    expect(ensureJsonValue(tree, "nx.json", ["namedInputs", "default", "x"], 1)).toMatch(
      /namedInputs\.default in nx\.json is not an object/,
    );
    tree.write("biome.jsonc", "{ // comment\n}\n");
    expect(ensureJsonValue(tree, "biome.jsonc", ["a"], 1)).toMatch(/is not plain JSON/);
  });
});

describe("ensureCatalogEntry", () => {
  beforeEach(() => tree.write("pnpm-workspace.yaml", WORKSPACE));

  it("adds an entry in alphabetical place, above the comment of the entry after it, once", () => {
    twice(tree, () => ensureCatalogEntry(tree, "@nx/js", "24.1.1"));
    twice(tree, () => ensureCatalogEntry(tree, "yaml", "2.9.1", { comment: ["For the update."] }));
    twice(tree, () => ensureCatalogEntry(tree, "zz", "1.0.0"));
    expect(tree.read("pnpm-workspace.yaml", "utf-8")).toBe(`packages:
  - packages/*

# Every version lives here.
catalog:
  # Launchway's own packages.
  "@launchway/nx": 0.1.0
  # Nx and its plugins.
  "@nx/devkit": 24.1.1
  "@nx/js": 24.1.1
  nx: 24.1.1
  # For the update.
  yaml: 2.9.1
  # Comes last.
  zod: 4.6.7
  zz: 1.0.0

saveExact: true
`);
  });

  it("keeps another version unless told to replace it", () => {
    expect(ensureCatalogEntry(tree, "nx", "24.2.0")).toMatch(
      /^Manual step: The catalog in pnpm-workspace\.yaml has nx 24\.1\.1; Launchway is tested with 24\.2\.0/,
    );
    twice(tree, () => ensureCatalogEntry(tree, "nx", "24.2.0", { replace: true }));
    twice(tree, () => ensureCatalogEntry(tree, "@nx/devkit", "24.2.0", { replace: true }));
    const text = tree.read("pnpm-workspace.yaml", "utf-8") as string;
    expect(text).toContain('  "@nx/devkit": 24.2.0\n  nx: 24.2.0\n');
    expect(text.split("\n").length).toBe(WORKSPACE.split("\n").length);
  });

  it("returns a manual step when there is no catalog", () => {
    tree.write("pnpm-workspace.yaml", "packages:\n  - packages/*\n");
    expect(ensureCatalogEntry(tree, "nx", "24.1.1")).toMatch(
      /^Manual step: pnpm-workspace\.yaml has no catalog/,
    );
    tree.delete("pnpm-workspace.yaml");
    expect(ensureCatalogEntry(tree, "nx", "24.1.1")).toMatch(/has no catalog/);
  });
});
