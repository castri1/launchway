import type { Tree } from "@nx/devkit";
import { createTree } from "@nx/devkit/testing";
import { beforeEach, describe, expect, it } from "vitest";
import { loadDocs } from "../../preset/docs.ts";
import { readTemplates } from "../../preset/templates.ts";
import { MANUAL_STEP_PREFIX } from "../helpers.ts";
import { OLD_AGENTS_BULLET, OLD_DESIGN_SECTION, OLD_SKILL_SECTION_4 } from "./old-texts.ts";
import wellArchitectedPhilosophy, {
  AGENTS_MD,
  DESIGN_MD,
  RECORD,
  RECORDS_INDEX,
  replacements,
  SKILL_MD,
} from "./well-architected-philosophy.ts";

const templates = readTemplates();
const docs = loadDocs();

/** The files this migration changes, as the preset writes them from 0.5.0 on. */
const NOW: Record<string, string> = {
  [AGENTS_MD]: templates.get(AGENTS_MD) as string,
  [SKILL_MD]: templates.get(SKILL_MD) as string,
  [DESIGN_MD]: docs[DESIGN_MD] as string,
  [RECORDS_INDEX]: docs[RECORDS_INDEX] as string,
};
const RECORD_ROW = /^\| \[0013\]\(0013-[^)]+\) \| .+ \| .+ \|\n/m;

/**
 * The same files as the preset of 0.1.0 to 0.4.0 wrote them: today's with every new text put
 * back to the old one, and without record 0013 in the index.
 */
const BEFORE: Record<string, string> = { ...NOW };
for (const { path, old, now } of replacements()) {
  BEFORE[path] = (BEFORE[path] as string).replace(now, () => old);
}
BEFORE[RECORDS_INDEX] = (NOW[RECORDS_INDEX] as string).replace(RECORD_ROW, "");

const write = (tree: Tree, files: Record<string, string>) => {
  for (const [path, text] of Object.entries(files)) tree.write(path, text);
};
const read = (tree: Tree, path: string) => tree.read(path, "utf-8");

describe("0.5.0 well-architected-philosophy", () => {
  let tree: Tree;
  beforeEach(() => {
    tree = createTree();
    write(tree, BEFORE);
  });

  it("knows the old texts, and the preset no longer writes them", () => {
    for (const { path, old, now } of replacements()) {
      expect(now, path).not.toBe(old);
      expect(NOW[path], path).toContain(now);
      expect(NOW[path], path).not.toContain(old);
      expect((BEFORE[path] as string).split(old), path).toHaveLength(2);
    }
    expect(OLD_AGENTS_BULLET).toContain("Consider the Well-Architected pillars when designing");
    expect(OLD_SKILL_SECTION_4).toMatch(/^## 4\. What to check, per pillar\n/);
    expect(OLD_DESIGN_SECTION).toMatch(/^### Well-Architected by default\n/);
    expect(NOW[RECORDS_INDEX]).toMatch(RECORD_ROW);
    expect(BEFORE[RECORDS_INDEX]).not.toMatch(RECORD_ROW);
  });

  it("turns the files as the preset of 0.1.0 to 0.4.0 wrote them into the preset's of now", () => {
    expect(wellArchitectedPhilosophy(tree)).toEqual([]);
    for (const [path, text] of Object.entries(NOW)) expect(read(tree, path), path).toBe(text);
    expect(read(tree, RECORD)).toBe(docs[RECORD]);
  });

  it("changes nothing the second time", () => {
    wellArchitectedPhilosophy(tree);
    const after = Object.fromEntries(Object.keys(NOW).map((path) => [path, read(tree, path)]));
    expect(wellArchitectedPhilosophy(tree)).toEqual([]);
    for (const [path, text] of Object.entries(after)) expect(read(tree, path), path).toBe(text);
  });

  it("keeps the rest of each file as the repository has it", () => {
    const own = `${BEFORE[AGENTS_MD]}\n## Our own section\n\nWritten by this repository.\n`;
    tree.write(AGENTS_MD, own);
    expect(wellArchitectedPhilosophy(tree)).toEqual([]);
    expect(read(tree, AGENTS_MD)).toBe(
      `${NOW[AGENTS_MD]}\n## Our own section\n\nWritten by this repository.\n`,
    );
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
    expect(read(tree, SKILL_MD)).toBe(NOW[SKILL_MD]);
    expect(read(tree, DESIGN_MD)).toBe(NOW[DESIGN_MD]);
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
    for (const { path, now, what } of replacements()) {
      if (path === SKILL_MD && !what.startsWith("section 4")) expect(skill).toContain(now);
    }
  });

  it("returns a manual step for each text of a missing file, and creates none", () => {
    tree.delete(SKILL_MD);
    const steps = wellArchitectedPhilosophy(tree);
    expect(steps).toHaveLength(3);
    for (const step of steps) expect(step).toMatch(/^Manual step: \.claude\/skills\/.* is missing/);
    expect(tree.exists(SKILL_MD)).toBe(false);
  });

  it("keeps a record 0013 the repository already has with other content, with a step", () => {
    tree.write(RECORD, "# 0013. Something else\n");
    const steps = wellArchitectedPhilosophy(tree);
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatch(/0013-.*already exists with other content/);
    expect(read(tree, RECORD)).toBe("# 0013. Something else\n");
  });

  it("returns a manual step when the records' index has no table to add the row to", () => {
    tree.write(RECORDS_INDEX, "# Launchway's decision records\n\nNone yet.\n");
    const steps = wellArchitectedPhilosophy(tree);
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatch(/has no table under "Launchway's decision records"/);
  });
});
