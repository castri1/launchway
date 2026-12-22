// `pnpm check:templates`: fails if a synthesized CloudFormation template creates an IAM user or
// access key (docs/design.md section 5, "Security controls"), if two APIs map the same base
// path on the account's API domain in one environment, or if a template was synthesized without
// cdk-nag and the Launchway checks (no "Launchway::Checks" mark, or a cdk.out/ folder without
// CDK's validation-report.json or with a failed check in it). Run it after `pnpm synth`.
import { checkTemplates } from "./iam-users.ts";

const { templates, problems } = await checkTemplates(process.cwd());

if (templates.length === 0) {
  console.log(
    "check:templates: no templates under any cdk.out/ folder; nothing to check (run `pnpm synth` first).",
  );
} else if (problems.length === 0) {
  console.log(
    `check:templates: ${templates.length} template(s) checked; all were synthesized with cdk-nag and the Launchway checks, none creates an IAM user or access key, and no API base path is mapped twice.`,
  );
} else {
  console.error(`check:templates: ${problems.length} problem(s):\n`);
  for (const problem of problems) console.error(`- ${problem}`);
  process.exitCode = 1;
}
