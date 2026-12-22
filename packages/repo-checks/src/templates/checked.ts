import { readFile } from "node:fs/promises";
import path from "node:path";
import type { ParsedTemplate } from "./api-mappings.ts";

/**
 * The report CDK writes at the top of the cloud assembly folder (`cdk.out/`) after its
 * validation plugins run (`VALIDATION_REPORT_FILE` in aws-cdk-lib's cx-api). It lists only
 * findings and plugin failures: a clean run writes `"pluginReports": []`, and so does an app
 * without cdk-nag, because CDK's built-in CloudFormation validation runs in every app. So the
 * report shows that validation finished and whether it failed, not that cdk-nag ran; the
 * template mark below shows that.
 */
export const VALIDATION_REPORT = "validation-report.json";

/**
 * The template `Metadata` key that `addChecks()` from `@launchway/cdk-patterns` writes in every
 * template of an app whose synthesis runs cdk-nag and the Launchway checks, with the names of
 * those validation plugins. Keep it in step with `CHECKS_METADATA_KEY` and
 * `CHECKS_METADATA_VALUE` in packages/cdk-patterns/src/checks.ts.
 */
export const CHECKS_METADATA_KEY = "Launchway::Checks";
export const REQUIRED_CHECKS: readonly string[] = [
  "AwsSolutions",
  "Launchway",
  "LaunchwaySuppressions",
];

const FIX =
  "Fix: build the app with launchwayApp() from @launchway/cdk-patterns (an app that is not a project calls addChecks(app) from the same package), then synthesize again with `pnpm synth <project>`.";

/** The `cdk.out` folder a template belongs to: the path up to its first `cdk.out` segment. */
export function assemblyFolder(file: string): string {
  const segments = file.split("/");
  const index = segments.indexOf("cdk.out");
  return index === -1 ? path.posix.dirname(file) : segments.slice(0, index + 1).join("/");
}

/**
 * One message per template that does not carry the mark of the checks: it was synthesized by an
 * app that skipped cdk-nag, such as one built with `new App()` instead of `launchwayApp()`.
 */
export function findUncheckedTemplates(templates: readonly ParsedTemplate[]): string[] {
  const problems: string[] = [];
  for (const { file, template } of templates) {
    const metadata = (template as { Metadata?: unknown } | null)?.Metadata;
    const mark =
      typeof metadata === "object" && metadata !== null
        ? (metadata as Record<string, unknown>)[CHECKS_METADATA_KEY]
        : undefined;
    const missing = REQUIRED_CHECKS.filter((c) => !Array.isArray(mark) || !mark.includes(c));
    if (missing.length > 0) {
      problems.push(
        `${file}: was synthesized without ${missing.join(", ")} (its Metadata has no "${CHECKS_METADATA_KEY}" listing them), so cdk-nag and the Launchway checks did not run on it. ${FIX}`,
      );
    }
  }
  return problems;
}

interface PluginReport {
  readonly pluginName?: unknown;
  readonly conclusion?: unknown;
  readonly violations?: unknown;
}

/**
 * One message per `cdk.out` folder with templates whose validation report is missing, is not
 * valid JSON, or records a failed check: its templates come from a synthesis that did not run
 * CDK's validation, or that failed it.
 */
export async function checkValidationReports(
  root: string,
  templateFiles: readonly string[],
): Promise<string[]> {
  const folders = [...new Set(templateFiles.map(assemblyFolder))].sort();
  const problems: string[] = [];
  for (const folder of folders) {
    const file = `${folder}/${VALIDATION_REPORT}`;
    let text: string;
    try {
      text = await readFile(path.join(root, file), "utf8");
    } catch {
      problems.push(
        `${folder}: has templates but no ${VALIDATION_REPORT}, so CDK's validation, which runs cdk-nag, did not run. ${FIX}`,
      );
      continue;
    }
    let report: { pluginReports?: unknown };
    try {
      report = JSON.parse(text) as { pluginReports?: unknown };
    } catch (error) {
      problems.push(
        `${file}: is not valid JSON (${(error as Error).message}). Synthesize again with \`pnpm synth <project>\`.`,
      );
      continue;
    }
    const plugins = Array.isArray(report?.pluginReports)
      ? (report.pluginReports as PluginReport[])
      : [];
    const failed = plugins.filter((p) => p?.conclusion === "failure");
    if (failed.length > 0) {
      const names = failed
        .map((p) => {
          const count = Array.isArray(p.violations) ? p.violations.length : 0;
          return `${String(p.pluginName)} (${count} finding(s))`;
        })
        .join(", ");
      problems.push(
        `${file}: the synthesis that wrote these templates failed its checks: ${names}. Fix the findings it lists (accept one only with suppress() from @launchway/cdk-patterns), then synthesize again with \`pnpm synth <project>\`.`,
      );
    }
  }
  return problems;
}
