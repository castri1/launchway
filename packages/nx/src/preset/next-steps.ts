/**
 * A new repository's `NEXT-STEPS.md`, rendered from the answers: every step from the created
 * repository to its first deploy, in order, with this repository's names, accounts and
 * commands. create-launchway prints only a short list and points here. The file is for the
 * first days: once the steps are done, it is deleted, and README.md, AGENTS.md and
 * docs/launchway/ keep what it explains.
 */
import {
  isPlaceholderAccountId,
  type LaunchwayAnswers,
  type LaunchwayConfig,
  MAIN_RULESET_WHY,
  mainRulesetCommand,
  needsApproval,
} from "@launchway/config";
import { item, paragraph } from "../shared/prose.ts";

export const NEXT_STEPS_FILE = "NEXT-STEPS.md";

const CONFIG_FILE = "platform/config/environments.ts";

const bash = (lines: readonly string[]) => ["```bash", ...lines, "```"].join("\n");

/** NEXT-STEPS.md for these answers. */
export function nextStepsDoc(answers: LaunchwayAnswers, config: LaunchwayConfig): string {
  const { owner, repo } = answers.github;
  const name = `${owner}/${repo}`;
  const { devops, environments } = config;
  const envs = environments.map((env) => env.name);
  const later = [
    ...(answers.devops.account === undefined ? ["devops"] : []),
    ...answers.environments.filter((env) => env.account === undefined).map((env) => env.name),
  ];
  const approved = environments
    .filter((env) => needsApproval(env, environments))
    .map((env) => env.name);
  const id = (account: string) =>
    isPlaceholderAccountId(account) ? `\`${account}\` (placeholder)` : `\`${account}\``;
  const ids = devops.github.ids;

  const sections: string[] = [
    "# Next steps",
    paragraph(
      `This repository was created with Launchway, and its checks pass. These are the steps from here to its first deploy, in the order they must happen, with the commands for this repository: \`${name}\` on GitHub and the accounts in \`${CONFIG_FILE}\`. Once they are done, delete this file in a pull request: \`README.md\`, \`AGENTS.md\` and \`docs/launchway/\` keep everything it explains.`,
    ),

    "## 1. Run the checks",
    bash(["pnpm check"]),
    paragraph(
      "They pass on a new repository. If create-launchway made no first commit (git didn't know your name and email), make it before anything else:",
    ),
    bash([
      'git config --global user.name "Your Name"',
      'git config --global user.email "you@example.com"',
      'git add -A && git commit -m "Initial commit"',
    ]),

    "## 2. Put it on GitHub and protect `main`",
    bash(["pnpm github:setup"]),
    paragraph(
      "It does the three steps below with the GitHub CLI (`gh`, signed in with `gh auth login`). It explains each step and asks before it changes anything, and it skips what is already done, so it is safe to run again. `pnpm github:setup --dry-run` shows what it would do and changes nothing; `--yes` asks nothing. If you prefer to run the commands yourself, they are below.",
    ),

    "### Create the repository and push",
    bash([`gh repo create ${name} --private --source . --push`]),
    paragraph("The repository is private. You can make it public later in its settings on GitHub."),

    "### Trust the repository's numeric IDs, if GitHub needs them",
    paragraph(
      `The pipelines' role in AWS trusts GitHub's sign-in (OIDC) tokens for this repository. GitHub names the repository in them by owner and name, unless it uses the immutable subject, which names it by numeric IDs: then the role must trust the IDs, set as \`devops.github.ids\` in \`${CONFIG_FILE}\`.`,
    ),
    ...(ids === undefined
      ? [
          "Check, once the repository exists:",
          bash([`gh api repos/${name}/actions/oidc/customization/sub`]),
          'If it says `"use_immutable_subject": true`, look up the IDs:',
          bash([`gh api repos/${name} --jq '{owner: .owner.id, repo: .id}'`]),
          paragraph(
            "Then write them in `devops.github` as `ids: { owner: <owner id>, repo: <repo id> }`, commit and push, before you protect `main` (afterwards a push to `main` is refused). Otherwise nothing is needed: the role trusts the repository by name.",
          ),
        ]
      : [
          paragraph(
            `create-launchway found that \`${name}\` uses the immutable subject, and wrote its IDs (owner ${ids.owner}, repository ${ids.repo}). Nothing is left to do.`,
          ),
        ]),

    "### Protect `main`",
    paragraph(
      `A ruleset named \`main\` lets changes reach \`main\` only through pull requests a code owner approves, with no force push and no deletion. ${MAIN_RULESET_WHY}`,
    ),
    bash(mainRulesetCommand(owner, repo)),
    paragraph(
      'Repository admins may bypass it only to merge a pull request without a second approval (nobody can approve their own pull request); they still can\'t push to `main`. GitHub protects the branches of a private repository only on a paid plan (GitHub Pro, Team or Enterprise): on GitHub Free it refuses with "Upgrade to GitHub Pro or make this repository public". Then upgrade the plan, or make the repository public if its code may be.',
    ),

    "## 3. Check the accounts and emails",
    paragraph(
      `\`${CONFIG_FILE}\` is the only place the accounts are set. Check them, and change them in a pull request:`,
    ),
    [
      "| Account | AWS account ID | Region | Alerts and budget emails |",
      "|---|---|---|---|",
      `| devops | ${id(devops.account)} | ${devops.region} | ${devops.alertEmail} |`,
      ...environments.map(
        (env) => `| ${env.name} | ${id(env.account)} | ${env.region} | ${env.alertEmail} |`,
      ),
    ].join("\n"),
    paragraph(
      "Each address gets its account's alarms, security findings and budget warnings: use a shared mailbox that outlives people, not a person's own address.",
    ),
    ...(later.length > 0
      ? [
          paragraph(
            `The accounts marked as placeholders (${later.join(", ")}) were left for later. Put their real 12-digit IDs in once the accounts exist, in a pull request. The pipelines stop before an account that is still a placeholder, and \`pnpm account:deploy\` refuses it.`,
          ),
        ]
      : []),

    "## 4. Set up the AWS accounts",
    paragraph(
      "A person does this once per account, from a laptop signed in to AWS; agents and CI never do. The commands check the account, the AWS profile and that the working tree is a clean `main` equal to `origin/main`, show what they will create and its fixed monthly cost, and ask first. Everything about them is in [`docs/launchway/accounts.md`](docs/launchway/accounts.md).",
    ),
    paragraph(
      "Sign in to each account first, with IAM Identity Center: `aws sso login --profile <profile>`. The commands find each account's profile in `~/.aws/config`.",
    ),

    "### devops first",
    "The devops account holds every pipeline.",
    bash([
      "pnpm account:bootstrap devops",
      "pnpm account:deploy devops     # the account setup, then the pipelines app",
    ]),
    [
      item(
        `Before you confirm the pipelines deploy, approve the GitHub connection in the AWS console (Developer Tools > Settings > Connections > \`platform-github\` > Update pending connection), and install the AWS Connector for GitHub app on \`${owner}\`. Without them, the first run of every pipeline fails at its Source step.`,
      ),
      item("Confirm the email AWS sends to the devops alerts address, or alarms reach nobody."),
    ].join("\n"),

    `### Then each environment, in order: ${envs.join(", ")}`,
    bash(
      envs.flatMap((env, i) => [
        ...(i === 0 ? [] : [""]),
        `pnpm account:bootstrap ${env}`,
        `pnpm account:deploy ${env}`,
      ]),
    ),
    "After each one:",
    [
      item("Confirm the email AWS sends to its alerts address."),
      item(
        `Set \`accountSetupVersion: 1\` for it in \`${CONFIG_FILE}\`, in a pull request. The pipelines stop before an environment that needs an approval (${approved.join(", ")}) until it is set.`,
      ),
    ].join("\n"),

    "### Then merge to `main`",
    paragraph(
      "The `deploy` workflow starts the pipelines of what changed. `pnpm release:status` shows how far a commit has got, and a person approves each deploy that needs an approval with `pnpm release:approve`.",
    ),

    "## 5. Add a domain and a project",
    bash([
      "pnpm new domain <domain>",
      "pnpm new project <domain> <name> --kind api --lang ts",
      "pnpm knowledge   # refresh docs/catalog/, then commit it with the rest",
      "pnpm check",
    ]),
    paragraph(
      '`README.md` ("Adding a domain and a project") shows more, and `pnpm new <generator> --help` lists each generator\'s options.',
    ),

    "## When you're done",
    "Delete this file in a pull request.",
  ];
  return `${sections.join("\n\n")}\n`;
}
