/**
 * 0.5.0: the Well-Architected Framework becomes the design philosophy for anything built in a
 * repository, stated once in general terms (decision 0013). Before, `AGENTS.md`, the
 * `/well-architected` skill and design.md section 9 described the pillars through the
 * technologies of Launchway's patterns (ARM64, dead-letter queues, DynamoDB `Scan`…). This
 * migration brings the new texts to repositories created before:
 *
 * - `AGENTS.md`: the bullet "Consider the Well-Architected pillars when designing" becomes
 *   "Design with the six Well-Architected pillars in mind";
 * - `.claude/skills/well-architected/SKILL.md`: the description line, the start of the evidence
 *   row for the patterns' sources, and section 4 (general questions per pillar);
 * - `docs/launchway/design.md`: row 13 of the decisions table and the subsection
 *   "Well-Architected by default"; and `docs/launchway/decisions/` gets record 0013 and its row
 *   in the index.
 *
 * Each text is replaced only where the file still has it exactly as Launchway wrote it from 0.1.0
 * to 0.4.0 (`old-texts.ts`); the new texts come from this version's preset templates and docs.
 * A text that is already new is left alone, so a second run changes nothing. Anything else
 * (an edited text, a missing file) is left as it is, with a manual step that says what to change.
 * A file checked out with CRLF line endings keeps them.
 * The "Well-Architected notes" in existing projects' READMEs are the projects' own text, in
 * `domains/`, and are not touched.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Tree } from "@nx/devkit";
import { loadDocs } from "../../preset/docs.ts";
import { readTemplates } from "../../preset/templates.ts";
import { ensureFile, ensureTableRow, manualStep, manualSteps } from "../helpers.ts";
import {
  OLD_AGENTS_BULLET,
  OLD_DESIGN_ROW_13,
  OLD_DESIGN_SECTION,
  OLD_SKILL_DESCRIPTION,
  OLD_SKILL_PATTERNS_ROW,
  OLD_SKILL_SECTION_4,
} from "./old-texts.ts";

export const AGENTS_MD = "AGENTS.md";
export const SKILL_MD = ".claude/skills/well-architected/SKILL.md";
export const DESIGN_MD = "docs/launchway/design.md";
export const RECORD = "docs/launchway/decisions/0013-well-architected-as-design-philosophy.md";
export const RECORDS_INDEX = "docs/launchway/decisions/README.md";
const RECORDS_HEADING = "Launchway's decision records";

/** Where a person finds this version's templates in the repository after the update. */
const TEMPLATES = "node_modules/@launchway/nx/src/preset/files/";

/**
 * Where a person reads Launchway's own `docs/<file>` of this version: the file at its release
 * tag on GitHub, from `repository` and `version` in this package's package.json (so no owner is
 * written here). Falls back to the copy inside the installed package when the manifest has no
 * GitHub repository.
 */
export function docsReference(file: string): string {
  const manifest = JSON.parse(
    readFileSync(path.resolve(import.meta.dirname, "../../../package.json"), "utf8"),
  ) as { version?: unknown; repository?: { url?: unknown } | string };
  const url =
    typeof manifest.repository === "object" ? manifest.repository.url : manifest.repository;
  const github =
    typeof url === "string"
      ? /github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?$/.exec(url)?.[1]
      : undefined;
  if (github === undefined || typeof manifest.version !== "string") {
    return `node_modules/@launchway/nx/dist/preset/reference.json (its "docs/launchway/${file}" entry)`;
  }
  return `https://github.com/${github}/blob/v${manifest.version}/docs/${file}`;
}

/** The text with every line break as CRLF. */
const crlf = (text: string) => text.replace(/\r?\n/g, "\r\n");
/** True when the file's lines end with CRLF (as git may check them out on Windows). */
const usesCrlf = (text: string | null) => text?.includes("\r\n") === true;

/** One text to replace in one file. */
export interface Replacement {
  readonly path: string;
  /** What the text is, for the manual step: "the bullet … in AGENTS.md". */
  readonly what: string;
  readonly old: string;
  readonly now: string;
  /** Where the new text is, for the manual step. */
  readonly reference: string;
}

/** The text of `text` from the line starting with `start` up to (without) the one with `end`. */
export function between(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  const to = from === -1 ? -1 : text.indexOf(end, from + start.length);
  if (from === -1 || to === -1) {
    throw new Error(
      `The 0.5.0 migration could not find "${start}" followed by "${end}" in Launchway's own text: update the migration to the texts it ships.`,
    );
  }
  return text.slice(from, to);
}

/** The line of `text` that starts with `start`, with its line break. */
function line(text: string, start: string): string {
  return `${between(text, `\n${start}`, "\n").slice(1)}\n`;
}

/** Every text this migration replaces, old and new. */
export function replacements(): Replacement[] {
  const templates = readTemplates();
  const agents = templates.get(AGENTS_MD) as string;
  const skill = templates.get(SKILL_MD) as string;
  const design = loadDocs()[DESIGN_MD] as string;
  const agentsReference = `${TEMPLATES}${AGENTS_MD}.template`;
  const skillReference = `${TEMPLATES}${SKILL_MD}.template`;
  return [
    {
      path: AGENTS_MD,
      what: 'the bullet "Consider the Well-Architected pillars when designing" under "How we build here"',
      old: OLD_AGENTS_BULLET,
      now: between(agents, "- **Design with the six Well-Architected pillars", "- **"),
      reference: agentsReference,
    },
    {
      path: SKILL_MD,
      what: "the description line",
      old: OLD_SKILL_DESCRIPTION,
      now: line(skill, "description: "),
      reference: skillReference,
    },
    {
      path: SKILL_MD,
      what: "the row for `node_modules/@launchway/cdk-patterns/src/` in section 2",
      old: OLD_SKILL_PATTERNS_ROW,
      now: between(skill, "| `node_modules/@launchway/cdk-patterns/src/` | ", "`api.ts`"),
      reference: skillReference,
    },
    {
      path: SKILL_MD,
      what: 'section 4 ("What to check, per pillar")',
      old: OLD_SKILL_SECTION_4,
      now: between(skill, "## 4. ", "## 5. "),
      reference: skillReference,
    },
    {
      path: DESIGN_MD,
      what: "row 13 of the decisions table",
      old: OLD_DESIGN_ROW_13,
      now: line(design, "| 13 | "),
      reference: docsReference("design.md"),
    },
    {
      path: DESIGN_MD,
      what: 'the subsection "Well-Architected by default" of section 9',
      old: OLD_DESIGN_SECTION,
      now: `${between(design, "### Well-Architected by default\n", "\n### ")}\n`,
      reference: docsReference("design.md"),
    },
  ];
}

/**
 * Replaces `old` with `now` in the file when it holds `old` exactly once and not `now` yet.
 * Returns a manual step, and changes nothing, when the file is missing or holds neither.
 */
export function replaceText(tree: Tree, replacement: Replacement): string | undefined {
  const { path, what, reference } = replacement;
  const byHand = `replace ${what} with Launchway's new text by hand (in ${reference}): the Well-Architected pillars are now a design philosophy for anything built here, not a list of technologies (Launchway's decision 0013).`;
  const text = tree.read(path, "utf-8");
  if (text === null) return manualStep(`${path} is missing, so the update could not ${byHand}`);
  // A file checked out with CRLF keeps its line endings: match and write the texts the same way.
  const old = usesCrlf(text) ? crlf(replacement.old) : replacement.old;
  const now = usesCrlf(text) ? crlf(replacement.now) : replacement.now;
  if (text.includes(now)) return undefined;
  if (text.split(old).length !== 2) {
    return manualStep(
      `${path} no longer has ${what} as Launchway wrote it, so it was left as it is: ${byHand}`,
    );
  }
  tree.write(
    path,
    text.replace(old, () => now),
  );
  return undefined;
}

export default function wellArchitectedPhilosophy(tree: Tree): string[] {
  const docs = loadDocs();
  const record = docs[RECORD] as string;
  const title = /^# \d{4}\. (.+)$/m.exec(record)?.[1] as string;
  const status = /^- Status: (.+)$/m.exec(record)?.[1] as string;
  const file = RECORD.split("/").at(-1) as string;
  // The record and its row take the line endings of the files already there.
  const recordCrlf = tree.exists(RECORD)
    ? usesCrlf(tree.read(RECORD, "utf-8"))
    : usesCrlf(tree.read(RECORDS_INDEX, "utf-8"));
  const indexCrlf = usesCrlf(tree.read(RECORDS_INDEX, "utf-8"));
  return manualSteps(
    ...replacements().map((replacement) => replaceText(tree, replacement)),
    ensureFile(tree, RECORD, recordCrlf ? crlf(record) : record, {
      reference: docsReference(`decisions/${file}`),
    }),
    // ensureTableRow splits and joins lines on "\n", and ignores a trailing "\r" when it reads
    // cells: a row ending in "\r" keeps a CRLF file CRLF.
    ensureTableRow(
      tree,
      RECORDS_INDEX,
      RECORDS_HEADING,
      `| [0013](${file}) | ${title} | ${status} |${indexCrlf ? "\r" : ""}`,
    ),
  ).map((step) => step.replace(/\r/g, ""));
}
