import { readFile } from "node:fs/promises";
import path from "node:path";
import { findFiles } from "../shared/files.ts";
import { findDuplicateApiMappings, type ParsedTemplate } from "./api-mappings.ts";
import { checkValidationReports, findUncheckedTemplates } from "./checked.ts";

/** Resource types that create IAM users or their credentials. */
export const FORBIDDEN_TYPES: ReadonlySet<string> = new Set([
  "AWS::IAM::User",
  "AWS::IAM::AccessKey",
  "AWS::IAM::UserToGroupAddition",
  "AWS::IAM::UserPolicy",
]);

export const TEMPLATE_PATTERNS = ["**/cdk.out/**/*.template.json"];

const REASON =
  'People sign in through IAM Identity Center and workloads use roles; see design.md section 5 "Security controls".';

/** Returns one message per forbidden resource in a template; `file` is only used in the messages. */
export function findIamUsers(file: string, template: unknown): string[] {
  const resources = (template as { Resources?: unknown } | null)?.Resources;
  if (typeof resources !== "object" || resources === null) return [];
  const problems: string[] = [];
  for (const [logicalId, resource] of Object.entries(resources)) {
    const type = (resource as { Type?: unknown } | null)?.Type;
    if (typeof type === "string" && FORBIDDEN_TYPES.has(type)) {
      problems.push(`${file}: ${logicalId} is ${type}. ${REASON}`);
    }
  }
  return problems;
}

export interface TemplateReport {
  templates: string[];
  problems: string[];
}

/**
 * Scans every synthesized CloudFormation template under a cdk.out/ folder: no IAM users or
 * access keys, no API base path mapped twice in one environment, every template marked as
 * checked by cdk-nag and the Launchway checks, and every cdk.out folder with a validation report
 * that records no failed check.
 */
export async function checkTemplates(root: string): Promise<TemplateReport> {
  const templates = await findFiles(root, TEMPLATE_PATTERNS);
  const problems: string[] = [];
  const parsed: ParsedTemplate[] = [];
  for (const file of templates) {
    const text = await readFile(path.join(root, file), "utf8");
    let template: unknown;
    try {
      template = JSON.parse(text);
    } catch (error) {
      problems.push(
        `${file}: is not valid JSON (${(error as Error).message}). Fix: synthesize it again with \`pnpm synth <project>\`.`,
      );
      continue;
    }
    problems.push(...findIamUsers(file, template));
    parsed.push({ file, template });
  }
  problems.push(...(await checkValidationReports(root, templates)));
  problems.push(...findUncheckedTemplates(parsed));
  problems.push(...findDuplicateApiMappings(parsed));
  return { templates, problems };
}
