/**
 * The change summary a pipeline's Prepare action leaves in its output variables, for
 * `pnpm release:approve`. It is written by packages/pipelines/scripts/change-sets.ts (which tools
 * can't import: projects are not libraries); keep the two in step and raise SUMMARY_VERSION in
 * both when the format changes.
 *
 * Output variables of the Prepare action (PREPARE_VARIABLES in platform/pipelines):
 * - CHANGE_SET: `launchway-<pipeline execution ID>-<Prepare build number>`
 * - CHANGE_SET_IDS: each stack's change set ID, `<stack name>=<ID>` space separated; the Deploy
 *   action executes only these
 * - CHANGE_TOTALS: one line, such as `2 to add, 1 to modify (1 replacement)`
 * - CHANGE_SUMMARY: the summary below as JSON, gzip, then base64
 */
import { gunzipSync } from "node:zlib";

/** 2: names with the Prepare build number, and each stack's change set ID. */
export const SUMMARY_VERSION = 2;

export const PREPARE_VARIABLES = {
  changeSet: "CHANGE_SET",
  changeSetIds: "CHANGE_SET_IDS",
  totals: "CHANGE_TOTALS",
  summary: "CHANGE_SUMMARY",
} as const;

export interface ResourceChange {
  /** Add, Modify, Remove, Import, Dynamic or SyncWithActual. */
  readonly action: string;
  readonly logicalId: string;
  readonly type: string;
  /** For Modify: True, False or Conditional. */
  readonly replacement?: string;
  /** Delete, Retain, Snapshot, ReplaceAndDelete… */
  readonly policyAction?: string;
  readonly physicalId?: string;
}

export interface StackSummary {
  readonly stack: string;
  readonly stackName: string;
  /** The ID (ARN) of the change set summarized, which the Deploy action executes. */
  readonly changeSetId: string;
  readonly status: "changes" | "no-changes";
  readonly counts: Readonly<Record<string, number>>;
  readonly replacements: number;
  readonly removals: number;
  readonly changes: readonly ResourceChange[];
  /** Changes left out of `changes` to fit the output variable (never replacements or removals, unless every change was left out). */
  readonly omitted: number;
}

export interface ChangeSummary {
  readonly version: number;
  readonly unit: string;
  readonly commit: string;
  readonly environment: string;
  readonly account: string;
  readonly region: string;
  readonly changeSet: string;
  readonly preparedAt: string;
  readonly stacks: readonly StackSummary[];
}

/** Decodes CHANGE_SUMMARY. Throws with a reason when it isn't a summary this tool can read. */
export function decodeSummary(encoded: string): ChangeSummary {
  let parsed: unknown;
  try {
    parsed = JSON.parse(gunzipSync(Buffer.from(encoded, "base64")).toString("utf8"));
  } catch {
    throw new Error("the change summary can't be read (not gzip and base64 JSON)");
  }
  const summary = parsed as Partial<ChangeSummary>;
  if (summary.version !== SUMMARY_VERSION) {
    throw new Error(
      `the change summary has format version ${String(summary.version)}, and this tool reads version ${SUMMARY_VERSION}. Fix: update your clone (git pull) and run it again.`,
    );
  }
  if (!Array.isArray(summary.stacks) || typeof summary.changeSet !== "string") {
    throw new Error("the change summary has no stacks or no change set name");
  }
  checkSummary(parsed as Record<string, unknown>);
  return summary as ChangeSummary;
}

/*
 * The summary comes from the build output of the commit being approved, so it is checked
 * strictly before anything is shown: every field must have the shape CloudFormation and the
 * pipeline give it. A field that doesn't fails the whole summary, and release:approve then
 * refuses to approve. Error messages name the field, never its value.
 */
const ACTIONS = new Set(["Add", "Modify", "Remove", "Import", "Dynamic", "SyncWithActual"]);
const REPLACEMENTS = new Set(["True", "False", "Conditional"]);
const POLICY_ACTIONS = new Set([
  "Delete",
  "Retain",
  "Snapshot",
  "ReplaceAndDelete",
  "ReplaceAndRetain",
  "ReplaceAndSnapshot",
]);
const FIELD_PATTERNS = {
  unit: /^[A-Za-z0-9.@\-_]{1,100}$/,
  commit: /^[0-9a-f]{40}$/,
  environment: /^[a-z][a-z0-9-]{0,31}$/,
  account: /^\d{12}$/,
  region: /^[a-z]{2}(-[a-z]+)+-\d{1,2}$/,
  changeSet:
    /^launchway-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-[1-9][0-9]{0,9}$/,
  preparedAt: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/,
} as const;
/** A CDK stack artifact ID, such as `orders-api-staging` or `Stage/Stack`. */
const STACK_ID = /^[A-Za-z0-9._/-]{1,255}$/;
/** CloudFormation stack names: a letter, then letters, digits and hyphens. */
const STACK_NAME = /^[A-Za-z][A-Za-z0-9-]{0,127}$/;
/** CloudFormation logical IDs are alphanumeric. */
const LOGICAL_ID = /^[A-Za-z0-9]{1,255}$/;
/** `AWS::Lambda::Function`, `Custom::Thing`, `Company::Service::Resource::MODULE`. */
const RESOURCE_TYPE = /^[A-Za-z0-9_@-]{1,64}(::[A-Za-z0-9_@-]{1,64}){1,3}$/;
/** Physical IDs (names, ARNs, URLs): printable ASCII only, so nothing can steer the terminal. */
const PHYSICAL_ID = {
  test: (value: string) =>
    value.length <= 2048 &&
    [...value].every((c) => c.charCodeAt(0) >= 0x20 && c.charCodeAt(0) <= 0x7e),
};

function checkSummary(summary: Record<string, unknown>): void {
  for (const [field, pattern] of Object.entries(FIELD_PATTERNS)) {
    const value = summary[field];
    if (typeof value !== "string" || !pattern.test(value)) {
      throw new Error(`the change summary's ${field} is missing or malformed`);
    }
  }
  const stacks = summary.stacks as unknown[];
  // A change set ID is an ARN in this summary's account and region, for this change set name.
  const changeSetId = new RegExp(
    `^arn:aws[a-z-]*:cloudformation:${summary.region as string}:${summary.account as string}:changeSet/${summary.changeSet as string}/[0-9a-f-]{36}$`,
  );
  const names = new Set<string>();
  for (const [index, raw] of stacks.entries()) {
    checkStack(raw, `stack ${index + 1}`, changeSetId);
    const name = (raw as { stackName: string }).stackName;
    if (names.has(name)) throw new Error(`the change summary lists stack ${index + 1} twice`);
    names.add(name);
  }
}

/**
 * Each stack's change set ID, as the summary has it, in the form of CHANGE_SET_IDS (the variable
 * the Deploy action executes from): `<stack name>=<ID>`, space separated.
 */
export function changeSetIds(summary: ChangeSummary): string {
  return summary.stacks.map((s) => `${s.stackName}=${s.changeSetId}`).join(" ");
}

function checkStack(raw: unknown, where: string, changeSetId: RegExp): void {
  const fail = (what: string): never => {
    throw new Error(`the change summary's ${where} has ${what}`);
  };
  if (typeof raw !== "object" || raw === null) fail("no fields");
  const stack = raw as Record<string, unknown>;
  if (typeof stack.stack !== "string" || !STACK_ID.test(stack.stack)) fail("a malformed stack ID");
  if (typeof stack.stackName !== "string" || !STACK_NAME.test(stack.stackName)) {
    fail("a malformed stack name");
  }
  if (typeof stack.changeSetId !== "string" || !changeSetId.test(stack.changeSetId)) {
    fail("a malformed change set ID, or one of another change set, account or region");
  }
  if (stack.status !== "changes" && stack.status !== "no-changes") fail("an unknown status");
  for (const field of ["replacements", "removals", "omitted"]) {
    if (!isCount(stack[field])) fail(`a malformed ${field} count`);
  }
  const counts = stack.counts;
  if (typeof counts !== "object" || counts === null) fail("no counts");
  let counted = 0;
  for (const [action, n] of Object.entries(counts as Record<string, unknown>)) {
    if (!ACTIONS.has(action) || !isCount(n)) fail("a malformed count");
    counted += n as number;
  }
  if (!Array.isArray(stack.changes)) fail("no list of changes");
  const changes = stack.changes as unknown[];
  for (const [index, change] of changes.entries()) checkChange(change, fail, index + 1);
  if (counted !== changes.length + (stack.omitted as number)) {
    fail("counts that don't match its changes");
  }
  const count = (action: string) => (counts as Record<string, number>)[action] ?? 0;
  if (stack.status === "no-changes") {
    if (counted !== 0 || stack.replacements !== 0 || stack.removals !== 0) {
      fail("changes although its status is no-changes");
    }
    return;
  }
  if (count("Remove") !== stack.removals) fail("a removal total that doesn't match its counts");
  const listed = changes as ResourceChange[];
  const replacements = listed.filter(
    (c) => c.replacement === "True" || c.replacement === "Conditional",
  ).length;
  if (listed.length === 0) {
    // Everything was left out to fit: only the counts are shown.
    if ((stack.replacements as number) > count("Modify")) {
      fail("more replacements than modifications");
    }
    return;
  }
  // Risky changes are never left out while any change is listed (see StackSummary.omitted).
  for (const action of ACTIONS) {
    const tally = listed.filter((c) => c.action === action).length;
    const mustMatch = action === "Remove" || action === "Dynamic";
    if (mustMatch ? tally !== count(action) : tally > count(action)) {
      fail(`a ${action} count that doesn't match its changes`);
    }
  }
  if (replacements !== stack.replacements) {
    fail("a replacement total that doesn't match its changes");
  }
}

function checkChange(raw: unknown, fail: (what: string) => never, n: number): void {
  if (typeof raw !== "object" || raw === null) fail(`a malformed change ${n}`);
  const change = raw as Record<string, unknown>;
  const optional = (value: unknown, ok: (v: string) => boolean) =>
    value === undefined || (typeof value === "string" && ok(value));
  if (
    typeof change.action !== "string" ||
    !ACTIONS.has(change.action) ||
    typeof change.logicalId !== "string" ||
    !LOGICAL_ID.test(change.logicalId) ||
    typeof change.type !== "string" ||
    !RESOURCE_TYPE.test(change.type) ||
    !optional(change.replacement, (v) => REPLACEMENTS.has(v)) ||
    !optional(change.policyAction, (v) => POLICY_ACTIONS.has(v)) ||
    !optional(change.physicalId, (v) => PHYSICAL_ID.test(v))
  ) {
    fail(`a malformed change ${n}`);
  }
}

function isCount(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Removes terminal control characters (escape sequences, carriage returns, bidirectional
 * overrides) from text about to be printed, keeping line breaks. A last guard for text that
 * comes from outside this tool, such as commit IDs and problem messages.
 */
export function printable(text: string): string {
  return [...text].filter((c) => c === "\n" || !isControl(c.codePointAt(0) ?? 0)).join("");
}

/** C0 and C1 controls, DEL, and the bidirectional marks, embeddings, overrides and isolates. */
function isControl(code: number): boolean {
  return (
    code < 0x20 ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x200e ||
    code === 0x200f ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

/** Whether a change modifies a nested stack, whose own changes the summary doesn't list. */
export function isNestedStackChange(change: ResourceChange): boolean {
  return change.type === "AWS::CloudFormation::Stack" && change.action === "Modify";
}

/**
 * Whether a change replaces or removes a resource, or may (Conditional, Dynamic), or changes a
 * nested stack (its own changes aren't shown). Same rule as packages/pipelines/scripts/change-sets.ts.
 */
export function isRisky(change: ResourceChange): boolean {
  return (
    change.action === "Remove" ||
    change.action === "Dynamic" ||
    change.replacement === "True" ||
    change.replacement === "Conditional" ||
    isNestedStackChange(change)
  );
}

/** `2 to add, 1 to modify (1 replacement), 1 to remove`, or `no changes`. */
export function totals(stacks: readonly StackSummary[]): string {
  const sum = (action: string) => stacks.reduce((n, s) => n + (s.counts[action] ?? 0), 0);
  const replacements = stacks.reduce((n, s) => n + s.replacements, 0);
  const parts: string[] = [];
  const add = sum("Add");
  const modify = sum("Modify");
  const remove = sum("Remove");
  if (add > 0) parts.push(`${add} to add`);
  if (modify > 0) {
    parts.push(
      `${modify} to modify${replacements > 0 ? ` (${replacements} replacement${replacements === 1 ? "" : "s"})` : ""}`,
    );
  }
  if (remove > 0) parts.push(`${remove} to remove`);
  for (const other of ["Import", "Dynamic", "SyncWithActual"]) {
    const n = sum(other);
    if (n > 0) parts.push(`${n} ${other}`);
  }
  return parts.length === 0 ? "no changes" : parts.join(", ");
}
