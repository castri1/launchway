import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { findFiles, isOutsideSkippedDirs, matchesAny, SKIPPED_DIRS } from "../shared/files.ts";
import { listFilesAt, readFileAt, resolveBase } from "./git.ts";
import { diffEventSchema, type SchemaChange } from "./json-schema-diff.ts";
import { runOasdiff } from "./openapi.ts";

export const OPENAPI_PATTERNS = ["**/openapi.yaml", "**/openapi.yml", "**/openapi.json"];
export const EVENT_SCHEMA_PATTERNS = ["domains/*/libs/contracts/**/*.schema.json"];

/** Generated templates are not contracts. */
const SKIPPED = new Set([...SKIPPED_DIRS, "cdk.out"]);

const SEE_ALSO = 'see docs/design.md section 6, "Changes that span several projects"';

export interface ContractReport {
  /** Breaking changes: each one fails the check. */
  errors: string[];
  /** Changes a person should look at; they do not fail the check. */
  warnings: string[];
  /** What was compared, for the log. */
  notes: string[];
}

export interface ContractCheckOptions {
  /** The repository to check (its git top level). */
  root: string;
  /** `--base <ref>`; by default the merge-base with origin/main or main. */
  base?: string;
  /** Path to the oasdiff binary. */
  oasdiff: string;
  /** Fail instead of passing when no base commit can be found (set in CI). */
  requireBase?: boolean;
}

/** True if the `CI` environment variable is set to anything but an empty string, "false" or "0". */
export function isCI(value: string | undefined): boolean {
  return value !== undefined && value !== "" && value !== "false" && value !== "0";
}

/** `order-created.schema.json` → `OrderCreated`, unless the schema has a `title`. */
export function eventName(file: string, schema: unknown): string {
  const title = (schema as { title?: unknown } | null)?.title;
  if (typeof title === "string" && /^[A-Za-z][A-Za-z0-9]*$/.test(title)) return title;
  return path
    .basename(file, ".schema.json")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((part) => part[0]?.toUpperCase() + part.slice(1))
    .join("");
}

function eventFix(change: SchemaChange, name: string): string {
  const v2 = `or, if the event really has to change shape, publish a new event ${name}V2 next to ${name} and stop publishing ${name} only once no consumer reads it`;
  const field = `"${change.field}"`;
  switch (change.kind) {
    case "property-removed":
      return `keep ${field} in the schema and keep sending it; to rename it, add the new name as a new property next to the old one (add instead of change), ${v2}`;
    case "type-changed":
      return `keep the type of ${field}; add a new property with the new type instead (add instead of change), ${v2}`;
    case "became-optional":
      return `keep ${field} required, since consumers rely on it always being there, ${v2}`;
    default:
      return SEE_ALSO;
  }
}

function parseJson(
  text: string,
  label: string,
): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (error) {
    return { ok: false, error: `${label} is not valid JSON: ${(error as Error).message}` };
  }
}

function checkEventSchema(root: string, sha: string, file: string, report: ContractReport): void {
  const before = parseJson(readFileAt(root, sha, file), `${file} at the base commit`);
  const after = parseJson(readFileSync(path.join(root, file), "utf8"), file);
  if (!after.ok) {
    report.errors.push(`${after.error}. Fix: correct the JSON syntax.`);
    return;
  }
  if (!before.ok) {
    report.notes.push(`${before.error}; nothing to compare with`);
    return;
  }
  const name = eventName(file, before.value);
  for (const change of diffEventSchema(before.value, after.value)) {
    const where = `${file} ${change.pointer}`;
    if (change.severity === "breaking") {
      report.errors.push(
        `${where}: ${change.message}, which breaks consumers of ${name}. Fix: ${eventFix(change, name)} (${SEE_ALSO}).`,
      );
    } else if (change.kind === "enum-widened") {
      report.warnings.push(
        `${where}: ${change.message}. Consumers may not handle new values: make sure every consumer of ${name} accepts unknown values before producers send them.`,
      );
    } else {
      report.warnings.push(`${where}: ${change.message}.`);
    }
  }
}

function checkOpenApi(
  options: ContractCheckOptions,
  sha: string,
  file: string,
  report: ContractReport,
): void {
  for (const change of runOasdiff(options.oasdiff, options.root, sha, file)) {
    const where =
      `${file} ${[change.operation, change.path].filter(Boolean).join(" ") || change.section || ""}`.trim();
    const text = `${where}: [${change.id}] ${change.text}`;
    if (change.level >= 3) {
      report.errors.push(
        `${text}, which breaks existing clients. Fix: add instead of change (a new optional field, parameter or endpoint) and keep the old one; ` +
          `to remove an endpoint, mark it \`deprecated: true\` first and remove it in a later pull request once no client calls it (${SEE_ALSO}).`,
      );
    } else if (change.level === 2) {
      report.warnings.push(`${text}.${change.comment ? ` ${change.comment}` : ""}`);
    }
  }
}

/** Compares every API and event contract with the base commit. */
export async function checkContracts(options: ContractCheckOptions): Promise<ContractReport> {
  const report: ContractReport = { errors: [], warnings: [], notes: [] };
  const { root } = options;
  const patterns = [...OPENAPI_PATTERNS, ...EVENT_SCHEMA_PATTERNS];
  const current = await findFiles(root, patterns, SKIPPED);

  const base = resolveBase(root, options.base);
  if (!base.found && options.requireBase) {
    report.errors.push(
      `No base commit to compare contracts with (${base.reason}), and in CI the check must not pass without one. ` +
        "Fix: check out the full history (actions/checkout with fetch-depth: 0) so that origin/main exists, " +
        'or pass the base explicitly, for example `pnpm check:contracts --base "origin/$GITHUB_BASE_REF"` on a pull request.',
    );
    return report;
  }
  if (!base.found) {
    report.notes.push(
      current.length > 0
        ? `No base commit to compare with (${base.reason}): ${current.length} new contract(s), nothing to compare.`
        : `No base commit to compare with (${base.reason}) and no contracts yet: nothing to compare.`,
    );
    return report;
  }
  report.notes.push(`Comparing contracts with ${base.description}.`);

  const before = listFilesAt(root, base.sha).filter(
    (file) => matchesAny(file, patterns) && isOutsideSkippedDirs(file, SKIPPED),
  );
  const beforeSet = new Set(before);

  for (const file of before) {
    if (existsSync(path.join(root, file))) continue;
    const isEvent = matchesAny(file, EVENT_SCHEMA_PATTERNS);
    report.errors.push(
      isEvent
        ? `${file}: the event schema was removed, which breaks every consumer of ${eventName(file, undefined)}. ` +
            `Fix: restore it; remove an event only after no consumer subscribes to it: mark it "deprecated": true first, ` +
            `stop publishing it, and delete the schema in a later pull request. If you moved or renamed the file, keep the old path (${SEE_ALSO}).`
        : `${file}: the API document was removed, which removes every endpoint in it. ` +
            `Fix: restore it; mark its operations \`deprecated: true\` first and remove them in a later pull request once no client calls them. ` +
            `If you moved or renamed the file, keep the old path (${SEE_ALSO}).`,
    );
  }

  for (const file of current) {
    if (!beforeSet.has(file)) {
      report.notes.push(`${file}: new contract, nothing to compare.`);
    } else if (matchesAny(file, EVENT_SCHEMA_PATTERNS)) {
      checkEventSchema(root, base.sha, file, report);
    } else {
      checkOpenApi(options, base.sha, file, report);
    }
  }
  return report;
}
