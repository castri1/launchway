import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CfnResource,
  type IPolicyValidationContext,
  type IPolicyValidationPlugin,
  type PolicyValidationPluginReport,
  Stack,
  Stage,
  Validations,
} from "aws-cdk-lib";
import type { IConstruct } from "constructs";

/** A rule of `cdk-nag`'s AWS Solutions pack or of the Launchway checks, with an optional finding. */
const RULE_ID = /^(AwsSolutions|Launchway)-[A-Za-z0-9]+(\[.+\])?$/;
/** The pack prefix that CDK's validation report prints: `AwsSolutions::AwsSolutions-IAM4`. */
const PACK_PREFIX = /^(AwsSolutions|Launchway)::(.+)$/s;
/** Rule IDs the checks on synthesis report, in any form. */
const CHECKED_RULE = /^(AwsSolutions|Launchway)-/;
const MIN_REASON_LENGTH = 20;
const ACKNOWLEDGED = Validations.ACKNOWLEDGED_RULES_METADATA_KEY;
/** cdk-nag 2's suppression metadata. cdk-nag 3 ignores it, so it would only hide a mistake. */
const CDK_NAG_METADATA = "cdk_nag";

/**
 * The metadata entry `suppress()` writes next to each acknowledgement: the rule and the call
 * stack of the `suppress()` call, as absolute `file:line` locations, its caller first. The
 * knowledge catalog reads it to say where a suppression is declared. CDK's own trace of the
 * acknowledgement can't say: it folds every frame inside `node_modules` into one line, so in a
 * repository that installs this package, `suppress()` and its caller disappear from it.
 */
export const SUPPRESSION_SITE_METADATA = "launchway:suppression-site";
/** Frames recorded per suppress() call: enough to pass through nested patterns to the stack file. */
const SITE_FRAMES = 30;

/** What to write instead of any other kind of suppression. */
export const SUPPRESS_USAGE =
  'use suppress(construct, ruleId, reason) from @launchway/cdk-patterns, such as suppress(fn.role!, "AwsSolutions-IAM5[Resource::*]", "<why the finding does not apply, at least 20 characters>")';

/**
 * The acknowledgement metadata entries that suppress() wrote, with the data it wrote. Kept on
 * `globalThis` so that two copies of this module in one process agree.
 */
const WRITTEN: WeakMap<object, string> = (() => {
  const key = Symbol.for("@launchway/cdk-patterns.suppressions");
  const holder = globalThis as unknown as Record<symbol, WeakMap<object, string> | undefined>;
  holder[key] ??= new WeakMap<object, string>();
  return holder[key];
})();

/** A suppression in cdk-nag 2's style, as `NagSuppressions.addResourceSuppressions` took it. */
export interface SuppressionRule {
  /** The rule ID, in any form `suppress()` accepts. */
  readonly id: string;
  readonly reason: string;
  /**
   * Only these findings of the rule, such as `["Resource::*"]` or
   * `["Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"]`.
   * Each becomes `<id>[<finding>]`. Default: every finding of the rule.
   */
  readonly appliesTo?: readonly string[];
}

/**
 * Accepts a finding of `cdk-nag` (`AwsSolutions-…`) or of the Launchway checks
 * (`Launchway-…`) on a construct and everything under it. This is the only way to suppress a
 * check in this repository: the reason is required, shows up in the pull request, and is
 * recorded in the synthesized output. Synthesis fails on any other acknowledgement of these
 * rules, such as `Validations.of(x).acknowledge(...)` or `cdk_nag` metadata.
 *
 * The rule ID may be written as the synthesis error prints it:
 * - `AwsSolutions-IAM5[Resource::*]`: one finding of the rule;
 * - `AwsSolutions-IAM5`: every finding of the rule under the construct;
 * - `AwsSolutions::AwsSolutions-IAM5[Resource::*]`: the same, with the pack prefix of CDK's
 *   validation report.
 * cdk-nag 2's form also works: `suppress(construct, { id, reason, appliesTo: [...] })`.
 *
 * Suppress on the construct that has the finding (the path in the error) or one of its
 * parents, never on a whole stack or app: that would also hide findings in resources that are
 * added later and that nobody reviewed.
 *
 * @example
 * suppress(fn.role!, "AwsSolutions-IAM5[Resource::*]",
 *   "ec2:DescribeNetworkInterfaces does not support resource-level permissions.");
 */
export function suppress(scope: IConstruct, ruleId: string, reason: string): void;
export function suppress(
  scope: IConstruct,
  rules: SuppressionRule | readonly SuppressionRule[],
): void;
export function suppress(
  scope: IConstruct,
  ruleOrRules: string | SuppressionRule | readonly SuppressionRule[],
  reason?: string,
): void {
  const requested: { id: string; reason: string }[] = [];
  if (typeof ruleOrRules === "string") {
    requested.push({ id: normalizeRuleId(ruleOrRules), reason: reason ?? "" });
  } else {
    const rules: readonly SuppressionRule[] = isRuleList(ruleOrRules) ? ruleOrRules : [ruleOrRules];
    for (const rule of rules) {
      const id = normalizeRuleId(rule.id);
      if (rule.appliesTo === undefined) {
        requested.push({ id, reason: rule.reason });
        continue;
      }
      if (id.includes("[")) {
        throw new Error(
          `suppress(): "${rule.id}" already names one finding; leave appliesTo out, or give the bare rule ID.`,
        );
      }
      for (const finding of rule.appliesTo) {
        if (typeof finding !== "string") {
          throw new Error(
            `suppress(${id}): appliesTo takes the findings as strings, such as "Resource::*". Regular expressions are not supported: list each finding.`,
          );
        }
        requested.push({ id: normalizeRuleId(`${id}[${finding}]`), reason: rule.reason });
      }
    }
  }

  const frames = callSite();
  if (Stage.isStage(scope) || Stack.isStack(scope)) {
    throw new Error(
      `suppress(${requested.map((r) => r.id).join(", ")}) on ${scope.node.path || "the app"}: suppress on the construct that has the finding (the path in the synth error) or one of its parents, not on a whole stack or app. A stack-wide suppression also hides findings in resources added later.`,
    );
  }
  for (const { id, reason: text } of requested) {
    const trimmed = text.trim();
    if (trimmed.length < MIN_REASON_LENGTH) {
      throw new Error(
        `suppress(${id}) on ${scope.node.path}: write a reason of at least ${MIN_REASON_LENGTH} characters that says why the rule doesn't apply or why the risk is accepted.`,
      );
    }
    Validations.of(scope).acknowledge({ id, reason: trimmed });
    // Mark the entry just written, so checkSuppressions() can tell it from other acknowledgements.
    const entry = scope.node.metadata.at(-1);
    if (entry?.type === ACKNOWLEDGED) WRITTEN.set(entry, JSON.stringify(entry.data));
    scope.node.addMetadata(SUPPRESSION_SITE_METADATA, { rule: id, frames }, { stackTrace: false });
  }
}

/**
 * The call stack of a `suppress()` call, without `suppress()` itself, as absolute `file:line`
 * locations: its caller first. Frames without a file (Node.js internals, `<anonymous>`) are left
 * out.
 */
function callSite(): string[] {
  const holder: { stack?: string } = {};
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = SITE_FRAMES;
  try {
    Error.captureStackTrace(holder, suppress);
  } finally {
    Error.stackTraceLimit = limit;
  }
  return (holder.stack ?? "")
    .split("\n")
    .map(frameFileLine)
    .filter((frame) => frame !== null);
}

/** `    at fn (file:///repo/x.ts:12:5)` or `    at /repo/x.js:12:5` → `/repo/x.ts:12`. */
export function frameFileLine(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("at ")) return null;
  const location = /\(([^()]+)\)$/.exec(trimmed)?.[1] ?? trimmed.slice(3);
  const match = /^(.+?):(\d+)(?::\d+)?$/.exec(location);
  if (!match) return null;
  const [, where, lineNumber] = match as unknown as [string, string, string];
  let file: string;
  try {
    file = where.startsWith("file:") ? fileURLToPath(where) : where;
  } catch {
    return null;
  }
  return path.isAbsolute(file) ? `${file}:${lineNumber}` : null;
}

/**
 * The bare rule ID cdk-nag checks against, from any form the synthesis error or cdk-nag's
 * documentation shows: `AwsSolutions-IAM4`, `AwsSolutions-IAM4[Policy::…]`,
 * `AwsSolutions::AwsSolutions-IAM4[…]` or the same in quotes, as copied from
 * `Acknowledge with '…'`.
 */
export function normalizeRuleId(input: string): string {
  let id = input.trim().replace(/^['"`](.*)['"`]$/s, "$1");
  id = id.replace(/^annotation::/i, "");
  const prefixed = PACK_PREFIX.exec(id);
  if (prefixed) {
    const [, pack, rest] = prefixed as unknown as [string, string, string];
    if (!rest.startsWith(`${pack}-`)) {
      throw new Error(
        `suppress(): "${input}" mixes packs: the rule after "${pack}::" must start with "${pack}-".`,
      );
    }
    id = rest;
  }
  if (!RULE_ID.test(id)) {
    throw new Error(
      `suppress(): "${input}" is not a rule ID. Copy it from the synth error, such as AwsSolutions-IAM5 or AwsSolutions-IAM5[Resource::*].`,
    );
  }
  return id;
}

export interface Suppression {
  /** The construct the suppression is on. */
  readonly path: string;
  /** The bare rule ID, such as `AwsSolutions-IAM5[Resource::*]`. */
  readonly ruleId: string;
  readonly reason: string;
  /** The ID as recorded, such as `Annotation::AwsSolutions-IAM5[Resource::*]`. */
  readonly recordedId: string;
  /** Whether `suppress()` wrote it. Synthesis fails on every other one. */
  readonly viaSuppress: boolean;
}

/**
 * Lists every suppression of a cdk-nag or Launchway rule under a scope, in any form: written by
 * `suppress()`, by `Validations.of(x).acknowledge()` (with or without the pack prefix), or as
 * `cdk_nag` metadata. For reviews and tests.
 */
export function listSuppressions(scope: IConstruct): Suppression[] {
  const found: Suppression[] = [];
  for (const node of scope.node.findAll()) {
    const path = node.node.path;
    for (const entry of node.node.metadata) {
      if (entry.type === ACKNOWLEDGED && entry.data) {
        for (const [recordedId, reason] of Object.entries(entry.data as Record<string, unknown>)) {
          const ruleId = checkedRuleId(recordedId);
          if (ruleId === undefined) continue;
          found.push({
            path,
            ruleId,
            reason: String(reason ?? ""),
            recordedId,
            viaSuppress: writtenBySuppress(entry),
          });
        }
      }
      if (entry.type === CDK_NAG_METADATA) {
        found.push(...cdkNagRules(path, entry.data));
      }
    }
    if (CfnResource.isCfnResource(node)) {
      found.push(...cdkNagRules(path, node.getMetadata(CDK_NAG_METADATA)));
    }
  }
  return found;
}

/** A suppression that synthesis rejects, and why. */
interface SuppressionProblem {
  readonly path: string;
  readonly rule: "OnlySuppress" | "SuppressionReason";
  readonly message: string;
}

function suppressionProblems(scope: IConstruct): SuppressionProblem[] {
  const problems: SuppressionProblem[] = [];
  for (const s of listSuppressions(scope)) {
    if (!s.viaSuppress) {
      problems.push({
        path: s.path,
        rule: "OnlySuppress",
        message: `"${s.recordedId}" is suppressed without suppress(). Only suppress() may accept a check finding: ${SUPPRESS_USAGE}. Remove the Validations.of(...).acknowledge() call or cdk_nag metadata.`,
      });
    } else if (s.reason.trim().length < MIN_REASON_LENGTH) {
      problems.push({
        path: s.path,
        rule: "SuppressionReason",
        message: `the suppression of ${s.ruleId} has a reason under ${MIN_REASON_LENGTH} characters. Say why the rule doesn't apply or why the risk is accepted.`,
      });
    }
  }
  return problems;
}

/**
 * Errors for every suppression of a cdk-nag or Launchway rule that `suppress()` did not write,
 * or whose reason is too short. On synthesis, `SuppressionChecks` reports the same problems.
 */
export function checkSuppressions(scope: IConstruct): string[] {
  return suppressionProblems(scope).map((p) => `${p.path}: ${p.message}`);
}

/**
 * The validation plugin that fails synthesis on any suppression of a cdk-nag or Launchway rule
 * that `suppress()` did not write, or whose reason is too short. `addChecks()` registers it next
 * to the rule packs, so it reads the construct tree when they do: after every construct
 * validation has run, it sees every acknowledgement that cdk-nag honours, including one added
 * inside a construct's `node.addValidation()`. Its findings are `fatal`, which no
 * acknowledgement can hide.
 */
export class SuppressionChecks implements IPolicyValidationPlugin {
  readonly name = "LaunchwaySuppressions";
  readonly ruleIds = ["OnlySuppress", "SuppressionReason"];

  validate(context: IPolicyValidationContext): PolicyValidationPluginReport {
    const problems = suppressionProblems(context.appConstruct);
    return {
      success: problems.length === 0,
      violations: problems.map((p) => ({
        ruleName: p.rule,
        description: `${p.path}: ${p.message}`,
        severity: "fatal",
        fix: SUPPRESS_USAGE,
        violatingResources: [{ constructPath: p.path, locations: [] }],
      })),
    };
  }
}

/** The text added to every check finding, so the error says how to accept it. */
export function suppressHint(ruleName: string): string {
  return `Fix the resource. If the finding is accepted, add suppress(construct, "${ruleName}", "<why it does not apply, at least ${MIN_REASON_LENGTH} characters>") from @launchway/cdk-patterns, on the construct above or one of its parents. Validations.of(...).acknowledge() and cdk_nag metadata fail synthesis.`;
}

function checkedRuleId(recordedId: string): string | undefined {
  const id = recordedId.replace(/^annotation::/i, "");
  const prefixed = PACK_PREFIX.exec(id);
  const bare = prefixed ? (prefixed[2] as string) : id;
  return CHECKED_RULE.test(bare) ? bare : undefined;
}

function writtenBySuppress(entry: { readonly data?: unknown }): boolean {
  const written = WRITTEN.get(entry);
  return written !== undefined && written === JSON.stringify(entry.data);
}

function cdkNagRules(path: string, data: unknown): Suppression[] {
  const rules = (data as { rules_to_suppress?: unknown } | undefined)?.rules_to_suppress;
  if (!Array.isArray(rules)) return [];
  return rules.map((rule: { id?: unknown; reason?: unknown }) => ({
    path,
    ruleId: String(rule?.id ?? ""),
    reason: String(rule?.reason ?? ""),
    recordedId: `${CDK_NAG_METADATA}:${String(rule?.id ?? "")}`,
    viaSuppress: false,
  }));
}

function isRuleList(
  value: SuppressionRule | readonly SuppressionRule[],
): value is readonly SuppressionRule[] {
  return Array.isArray(value);
}
