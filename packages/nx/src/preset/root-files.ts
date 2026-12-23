/**
 * The root files of a new repository rendered in code from the answers: README.md (the first
 * steps, with the answers' names and accounts). The other root files are templates
 * (`files/`, templates.ts); `platform/config/environments.ts` is rendered by environments.ts.
 */
import {
  type LaunchwayAnswers,
  type LaunchwayConfig,
  MAIN_RULESET_WHY,
  mainRulesetCommand,
} from "@launchway/config";

/** The `overrides:` block of a pnpm-workspace.yaml, with its entries, or "". */
export function overridesBlock(yaml: string): string {
  return /^overrides:\n(?:[ \t]+[^\n]*\n?)*/m.exec(yaml)?.[0] ?? "";
}

/** README.md: what this repository is and the first steps, in the order they must happen. */
export function readme(answers: LaunchwayAnswers, config: LaunchwayConfig): string {
  const envs = config.environments.map((env) => env.name);
  const placeholders = [
    ...(answers.devops.account === undefined ? ["devops"] : []),
    ...answers.environments.filter((env) => env.account === undefined).map((env) => env.name),
  ];
  const repo = `${answers.github.owner}/${answers.github.repo}`;
  return `# ${answers.name}

A monorepo for deploying TypeScript and Python projects to AWS, created with
[Launchway](docs/launchway/README.md). Code is grouped by business **domain** (\`domains/\`); each
domain holds **projects**, each with an app (TypeScript or Python) and its infrastructure (CDK).
Every project is deployed on its own by an AWS CodePipeline in the devops account, through the
environments ${envs.map((env) => `\`${env}\``).join(" → ")}.

- \`platform/config/environments.ts\`: the accounts, the region, the address ranges and the cost
  switches. The only place they are set.
- \`AGENTS.md\`: how this repository is built and the commands, for people and coding agents.
- \`docs/launchway/\`: Launchway's design and decisions; \`docs/decisions/\`: this repository's.

## Before you start

Node.js (\`.node-version\`), pnpm (corepack or \`npm i -g pnpm\`), [uv](https://docs.astral.sh/uv/),
the AWS CLI and [gitleaks](https://github.com/gitleaks/gitleaks) (the pre-commit hook runs it).
Then:

\`\`\`bash
pnpm install
uv sync --locked
bash node_modules/@launchway/repo-checks/scripts/install-oasdiff.sh   # once: the OpenAPI checker
pnpm check      # lint, types, tests, CloudFormation synthesis with cdk-nag, repository checks
\`\`\`

## First steps

Deploying the accounts is for a person, from a laptop (agents never do it). The commands check
the account, the AWS profile and that the working tree is a clean \`main\` equal to
\`origin/main\`, show what they will create and its fixed monthly cost, and ask first. Everything
about them is in [\`docs/launchway/accounts.md\`](docs/launchway/accounts.md).

1. **Push this repository** to GitHub as \`${repo}\`, on \`main\`, then **protect \`main\`**:
   changes only through pull requests approved by a code owner, no force push, no deletion.
   ${MAIN_RULESET_WHY}

   \`\`\`bash
${mainRulesetCommand(answers.github.owner, answers.github.repo)
  // Indented with the list item, EOF too: GitHub removes the indent when it renders the block.
  .map((line) => `   ${line}`)
  .join("\n")}
   \`\`\`
${
  placeholders.length > 0
    ? `\n2. **Fill in the account IDs** still marked as placeholders in
   \`platform/config/environments.ts\` (${placeholders.join(", ")}), in a pull request. Pipelines stop before
   an account that is still a placeholder.`
    : ""
}
${placeholders.length > 0 ? "3" : "2"}. **Sign in** to each account with IAM Identity Center: \`aws sso login --profile <profile>\`.
   The commands find each account's profile in \`~/.aws/config\` (and remember a choice in
   \`.launchway/profiles.local.json\`, which git ignores).
${placeholders.length > 0 ? "4" : "3"}. **The devops account**, which holds every pipeline:

   \`\`\`bash
   pnpm account:bootstrap devops
   pnpm account:deploy devops     # the account setup, then the pipelines app
   \`\`\`

   Before you confirm the pipelines deploy, approve the GitHub connection in the console
   (Developer Tools > Settings > Connections > \`platform-github\`), and install the AWS
   Connector for GitHub app on \`${answers.github.owner}\`. Confirm the alerts email sent to the
   devops address.
${placeholders.length > 0 ? "5" : "4"}. **Each environment, in order** (${envs.join(", ")}):

   \`\`\`bash
   pnpm account:bootstrap <environment>
   pnpm account:deploy <environment>
   \`\`\`

   Confirm the alerts email, then set \`accountSetupVersion: 1\` for that environment in
   \`platform/config/environments.ts\` in a pull request: pipelines stop before an environment
   that needs an approval until it is set.
${placeholders.length > 0 ? "6" : "5"}. **Merge to \`main\`.** The \`deploy\` workflow starts the pipelines of what changed.
   \`pnpm release:status\` shows how far a commit has got; a person approves each deploy to
   production, and to any other environment that needs an approval, with
   \`pnpm release:approve\`.

## Adding a domain and a project

\`\`\`bash
pnpm new domain billing
pnpm new project billing invoice-api --kind api --lang python
pnpm new event billing InvoiceIssued --producer invoice-api
pnpm new project billing invoice-mailer --kind worker --lang ts --event InvoiceIssued
pnpm knowledge   # refresh docs/catalog/, then commit it with the rest
pnpm check
\`\`\`

Each project gets its own pipeline. \`--dry-run\` shows what a generator would write; \`pnpm new
<generator> --help\` lists its options.

## Updating Launchway

\`pnpm launchway update\` raises the \`@launchway/*\` packages to a newer version and applies its
changes to this repository's own files. Review them in a pull request.
`;
}
