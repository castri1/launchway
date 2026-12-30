import { readFileSync } from "node:fs";
import path from "node:path";
import type { Tree } from "@nx/devkit";
import { createTree } from "@nx/devkit/testing";
import { beforeEach, describe, expect, it } from "vitest";
import { loadDocs } from "../../preset/docs.ts";
import { readTemplates } from "../../preset/templates.ts";
import { MANUAL_STEP_PREFIX } from "../helpers.ts";
import wellArchitectedPhilosophy, {
  AGENTS_MD,
  DESIGN_MD,
  RECORD,
  RECORDS_INDEX,
  replacements,
  SKILL_MD,
} from "./well-architected-philosophy.ts";

/**
 * The files as a repository created with 0.3.0 has them, taken from the v0.3.0 tag
 * (fixtures/v0.3.0-well-architected.txt). The texts did not change from 0.1.0 to 0.4.0, so a
 * wrong constant in old-texts.ts fails these tests.
 */
function readFixture(): Record<string, string> {
  const text = readFileSync(
    path.join(import.meta.dirname, "../../../fixtures/v0.3.0-well-architected.txt"),
    "utf8",
  );
  const files: Record<string, string> = {};
  const parts = text.split(/^===== (.+) =====\n/m);
  for (let index = 1; index < parts.length; index += 2) {
    files[parts[index] as string] = parts[index + 1] as string;
  }
  return files;
}

const BEFORE = readFixture();
const templates = readTemplates();
const docs = loadDocs();
const now = (pathOf: string, what: string) =>
  replacements().find((r) => r.path === pathOf && r.what.startsWith(what))?.now as string;

/**
 * `text` with the part from `start` up to (without) `end` replaced by `by`: found by its
 * headings and first words, not by the old texts the migration knows.
 */
function swap(text: string, start: string, end: string, by: string): string {
  const from = text.indexOf(start);
  const to = text.indexOf(end, from + start.length);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(-1);
  return text.slice(0, from) + by + text.slice(to);
}

const RECORD_FILE = RECORD.split("/").at(-1) as string;
const RECORD_ROW = `| [0013](${RECORD_FILE}) | The Well-Architected Framework as a design philosophy | Accepted |`;

/** What the migration must make of the 0.3.0 files. */
const AFTER: Record<string, string> = {
  [AGENTS_MD]: swap(
    BEFORE[AGENTS_MD] as string,
    "- **Consider the Well-Architected pillars",
    "- **Database migrations",
    now(AGENTS_MD, "the bullet"),
  ),
  [SKILL_MD]: [
    ["description: ", "\n", now(SKILL_MD, "the description").slice(0, -1)],
    ["| `node_modules/@launchway/cdk-patterns/src/` | ", "`api.ts`", now(SKILL_MD, "the row")],
    ["## 4. ", "## 5. ", now(SKILL_MD, "section 4")],
  ].reduce(
    (text, [start, end, by]) => swap(text, start as string, end as string, by as string),
    BEFORE[SKILL_MD] as string,
  ),
  [DESIGN_MD]: swap(
    swap(BEFORE[DESIGN_MD] as string, "| 13 | ", "\n", now(DESIGN_MD, "row 13").slice(0, -1)),
    "### Well-Architected by default\n",
    "### AWS Context",
    now(DESIGN_MD, "the subsection"),
  ),
  [RECORDS_INDEX]: `${BEFORE[RECORDS_INDEX]}${RECORD_ROW}\n`,
};

const crlf = (text: string) => text.replace(/\r?\n/g, "\r\n");
const write = (tree: Tree, files: Record<string, string>) => {
  for (const [file, text] of Object.entries(files)) tree.write(file, text);
};
const read = (tree: Tree, file: string) => tree.read(file, "utf-8");

describe("0.5.0 well-architected-philosophy", () => {
  let tree: Tree;
  beforeEach(() => {
    tree = createTree();
    write(tree, BEFORE);
  });

  it("the fixture is the 0.3.0 files, and the preset of now writes the new texts", () => {
    expect(Object.keys(BEFORE).sort()).toEqual(
      [AGENTS_MD, SKILL_MD, DESIGN_MD, RECORDS_INDEX].sort(),
    );
    expect(BEFORE[AGENTS_MD]).toContain(
      "- **Consider the Well-Architected pillars when designing**",
    );
    expect(BEFORE[SKILL_MD]).toContain("## 4. What to check, per pillar\n");
    expect(BEFORE[DESIGN_MD]).toContain("| Pillar | Built in |");
    expect(BEFORE[RECORDS_INDEX]).not.toContain("[0013]");
    for (const { path: file, now: text } of replacements()) {
      const current = file === DESIGN_MD ? docs[DESIGN_MD] : templates.get(file);
      expect(current, file).toContain(text);
    }
    expect(docs[RECORDS_INDEX]).toContain(RECORD_ROW);
    // The skill did not change between 0.3.0 and this version but for the migrated texts.
    expect(AFTER[SKILL_MD]).toBe(templates.get(SKILL_MD));
  });

  it("updates the files as 0.3.0 wrote them, with no manual step", () => {
    expect(wellArchitectedPhilosophy(tree)).toEqual([]);
    for (const [file, text] of Object.entries(AFTER)) expect(read(tree, file), file).toBe(text);
    expect(read(tree, RECORD)).toBe(docs[RECORD]);
  });

  it("changes nothing the second time", () => {
    wellArchitectedPhilosophy(tree);
    expect(wellArchitectedPhilosophy(tree)).toEqual([]);
    for (const [file, text] of Object.entries(AFTER)) expect(read(tree, file), file).toBe(text);
  });

  it("keeps CRLF line endings, and changes nothing the second time", () => {
    write(
      tree,
      Object.fromEntries(Object.entries(BEFORE).map(([file, text]) => [file, crlf(text)])),
    );
    expect(wellArchitectedPhilosophy(tree)).toEqual([]);
    for (const [file, text] of Object.entries(AFTER)) {
      expect(read(tree, file), file).toBe(crlf(text));
    }
    expect(read(tree, RECORD)).toBe(crlf(docs[RECORD] as string));

    expect(wellArchitectedPhilosophy(tree)).toEqual([]);
    for (const [file, text] of Object.entries(AFTER)) {
      expect(read(tree, file), file).toBe(crlf(text));
    }
  });

  it("keeps the rest of each file as the repository has it", () => {
    const own = "\n## Our own section\n\nWritten by this repository.\n";
    tree.write(AGENTS_MD, `${BEFORE[AGENTS_MD]}${own}`);
    expect(wellArchitectedPhilosophy(tree)).toEqual([]);
    expect(read(tree, AGENTS_MD)).toBe(`${AFTER[AGENTS_MD]}${own}`);
  });

  it("changes nothing and returns a manual step for a text the repository edited", () => {
    const edited = (BEFORE[AGENTS_MD] as string).replace(
      "Say which\n  one a trade-off favours",
      "Say which pillar a trade-off favours",
    );
    tree.write(AGENTS_MD, edited);
    const steps = wellArchitectedPhilosophy(tree);
    expect(steps).toHaveLength(1);
    expect(steps[0]?.startsWith(MANUAL_STEP_PREFIX)).toBe(true);
    expect(steps[0]).toMatch(/AGENTS\.md no longer has the bullet .* left as it is/);
    expect(steps[0]).toContain("node_modules/@launchway/nx/src/preset/files/AGENTS.md.template");
    expect(steps[0]).not.toContain("\n");
    expect(read(tree, AGENTS_MD)).toBe(edited);
    // The other files are still updated.
    expect(read(tree, SKILL_MD)).toBe(AFTER[SKILL_MD]);
    expect(read(tree, DESIGN_MD)).toBe(AFTER[DESIGN_MD]);
  });

  it("points at design.md and record 0013 at this version's tag on GitHub", () => {
    const version = (
      JSON.parse(readFileSync(path.join(import.meta.dirname, "../../../package.json"), "utf8")) as {
        version: string;
      }
    ).version;
    tree.write(
      DESIGN_MD,
      (BEFORE[DESIGN_MD] as string).replace("Sustainability | ARM", "Sustainability | Arm"),
    );
    tree.write(RECORD, "# 0013. Something else\n");
    const steps = wellArchitectedPhilosophy(tree);
    expect(steps).toHaveLength(2);
    expect(steps[0]).toMatch(
      new RegExp(`https://github\\.com/[^/\\s]+/[^/\\s]+/blob/v${version}/docs/design\\.md`),
    );
    expect(steps[1]).toMatch(/0013-.*already exists with other content/);
    expect(steps[1]).toMatch(new RegExp(`/blob/v${version}/docs/decisions/${RECORD_FILE}`));
    expect(read(tree, RECORD)).toBe("# 0013. Something else\n");
  });

  it("replaces each text on its own: an edited section 4 leaves the skill's other texts updated", () => {
    const edited = (BEFORE[SKILL_MD] as string).replace(
      "- **Sustainability:** ARM, scale to zero",
      "- **Sustainability:** Graviton, scale to zero",
    );
    tree.write(SKILL_MD, edited);
    const steps = wellArchitectedPhilosophy(tree);
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatch(/SKILL\.md no longer has section 4/);
    const skill = read(tree, SKILL_MD) as string;
    expect(skill).toContain("Graviton, scale to zero");
    expect(skill).toContain(now(SKILL_MD, "the description"));
    expect(skill).toContain(now(SKILL_MD, "the row"));
  });

  it("returns a manual step for each text of a missing file, and creates none", () => {
    tree.delete(SKILL_MD);
    const steps = wellArchitectedPhilosophy(tree);
    expect(steps).toHaveLength(3);
    for (const step of steps) expect(step).toMatch(/^Manual step: \.claude\/skills\/.* is missing/);
    expect(tree.exists(SKILL_MD)).toBe(false);
  });

  it("returns a manual step when the records' index has no table to add the row to", () => {
    tree.write(RECORDS_INDEX, "# Launchway's decision records\r\n\r\nNone yet.\r\n");
    const steps = wellArchitectedPhilosophy(tree);
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatch(/has no table under "Launchway's decision records"/);
    expect(steps[0]).not.toContain("\r");
  });
});
