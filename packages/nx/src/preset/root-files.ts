/**
 * The root files of a new repository rendered in code from the answers: README.md (the first
 * steps, with the answers' names and accounts). The other root files are templates
 * (`files/`, templates.ts); NEXT-STEPS.md is rendered by next-steps.ts and
 * `platform/config/environments.ts` by environments.ts.
 */
import { type LaunchwayAnswers, type LaunchwayConfig, MAIN_RULESET_WHY } from "@launchway/config";
import { item } from "../shared/prose.ts";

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
  const firstSteps = [
    `**Put this repository on GitHub and protect \`main\`**: \`pnpm github:setup\` creates \`${repo}\` and pushes \`main\`, trusts the repository's numeric IDs if GitHub needs them, and creates the ruleset that lets changes reach \`main\` only through pull requests approved by a code owner, with no force push and no deletion. ${MAIN_RULESET_WHY} It asks before each step and skips what is already done; \`--dry-run\` shows what it would do.`,
    ...(placeholders.length > 0
      ? [
          `**Fill in the account IDs** still marked as placeholders in \`platform/config/environments.ts\` (${placeholders.join(", ")}), in a pull request. Pipelines stop before an account that is still a placeholder.`,
        ]
      : []),
    `**Set up the accounts**, devops first, then each environment in order (${envs.join(", ")}): \`pnpm account:bootstrap <account>\`, then \`pnpm account:deploy <account>\`. Deploying them is for a person, from a laptop signed in with IAM Identity Center (agents never do it). The commands check the account, the AWS profile and that the working tree is a clean \`main\` equal to \`origin/main\`, show what they will create and its fixed monthly cost, and ask first. After each one, confirm the alerts email; after devops, approve its GitHub connection in the console; after an environment, set its \`accountSetupVersion: 1\` in \`platform/config/environments.ts\` in a pull request. Everything about them is in [\`docs/launchway/accounts.md\`](docs/launchway/accounts.md).`,
    "**Merge to `main`.** The `deploy` workflow starts the pipelines of what changed. `pnpm release:status` shows how far a commit has got; a person approves each deploy to production, and to any other environment that needs an approval, with `pnpm release:approve`.",
  ];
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

[\`NEXT-STEPS.md\`](NEXT-STEPS.md) walks through them for this repository, with every command, in
the order they must happen. Delete it once they are done; this section stays.

${firstSteps.map((step, i) => item(step, `${i + 1}.`)).join("\n")}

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
