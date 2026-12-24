/**
 * Comparing a repository's `main` ruleset, as GitHub returns it, with Launchway's
 * (`MAIN_RULESET_JSON` in @launchway/config). GitHub adds its own fields (`id`, `source`,
 * `_links`, newer rule parameters…), so only what Launchway sets is compared, and a rule
 * Launchway doesn't set is reported as extra.
 */
import { MAIN_RULESET_JSON } from "@launchway/config";

/** The body Launchway sends to create the ruleset. */
export const MAIN_RULESET: Readonly<Record<string, unknown>> = JSON.parse(MAIN_RULESET_JSON);

const show = (value: unknown) => (value === undefined ? "nothing" : JSON.stringify(value));

/** Where `actual` differs from `wanted`, on the keys `wanted` sets, as `path: actual, not wanted`. */
function differences(wanted: unknown, actual: unknown, where: string): string[] {
  if (Array.isArray(wanted)) {
    if (!Array.isArray(actual) || actual.length !== wanted.length) {
      return [`${where} is ${show(actual)}, not ${show(wanted)}`];
    }
    return wanted.flatMap((item, i) => differences(item, actual[i], `${where}[${i}]`));
  }
  if (typeof wanted === "object" && wanted !== null) {
    if (typeof actual !== "object" || actual === null || Array.isArray(actual)) {
      return [`${where} is ${show(actual)}, not ${show(wanted)}`];
    }
    const record = actual as Record<string, unknown>;
    return Object.entries(wanted).flatMap(([key, value]) =>
      differences(value, record[key], `${where}.${key}`),
    );
  }
  return wanted === actual ? [] : [`${where} is ${show(actual)}, not ${show(wanted)}`];
}

interface Rule {
  readonly type?: unknown;
  readonly parameters?: unknown;
}

/**
 * How the repository's ruleset differs from Launchway's, one line each; empty when it has
 * everything Launchway sets. Rules are matched by type.
 */
export function rulesetDifferences(actual: Readonly<Record<string, unknown>>): string[] {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(MAIN_RULESET)) {
    if (key === "rules") continue;
    lines.push(...differences(value, actual[key], key));
  }
  const wantedRules = MAIN_RULESET.rules as Rule[];
  const actualRules = Array.isArray(actual.rules) ? (actual.rules as Rule[]) : [];
  for (const rule of wantedRules) {
    const found = actualRules.find((candidate) => candidate.type === rule.type);
    if (found === undefined) {
      lines.push(`rule ${String(rule.type)} is missing`);
    } else if (rule.parameters !== undefined) {
      lines.push(...differences(rule.parameters, found.parameters, `rule ${String(rule.type)}`));
    }
  }
  for (const rule of actualRules) {
    if (!wantedRules.some((wanted) => wanted.type === rule.type)) {
      lines.push(`rule ${String(rule.type)} is extra (Launchway doesn't set it)`);
    }
  }
  return lines;
}
