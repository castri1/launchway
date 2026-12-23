# create-launchway

Part of Launchway, which deploys TypeScript and Python projects to AWS: the command that creates
a new Launchway repository.

```bash
npx create-launchway my-company                  # asks what it needs
npx create-launchway my-company --dry-run        # shows what it would do; writes nothing
npx create-launchway my-company --verbose        # also AWS's and gh's own messages, each command
npx create-launchway --help                      # every flag
```

It asks only what it can't know: the environments (`staging → prod` by default), which one is
production (asked unless exactly one is named `prod` or `production`), which other environments
need your approval before they deploy (production always does), the AWS account of devops and of
each environment (picked with the arrow keys from the profiles in
`~/.aws/config`, likely ones first, typed, or left for later), the region, the GitHub
repository, the platform owners (for `CODEOWNERS`), where alerts go, and the monthly budgets.
It checks that each chosen profile can sign in (`aws sts get-caller-identity`): an expired
sign-in is one warning with the `aws sso login` command to run, then you retry or go on. It
shows a summary and what each account costs (nothing with a fixed monthly cost is turned on),
and asks before creating anything. Ctrl+C stops it at any question, with nothing created.

`@<owner>` is offered as the platform owner only when the GitHub CLI says the owner is a user.
For an organization, a bare `@<organization>` is refused, typed or given with `--codeowner` or
`--answers` (exit code 2): CODEOWNERS needs a user or a team, such as `@acme/platform`.

While it creates the repository each step shows a spinner; the programs' output goes to a log
file, whose path is printed when a step fails.

It then writes `package.json` and `pnpm-workspace.yaml`, installs Nx and `@launchway/nx`, and runs
the `@launchway/nx:preset` generator, which writes the whole repository. The chosen profiles go
to `.launchway/profiles.local.json`, which git ignores, and the result is the first commit on
`main`.

## Without prompts (agents, CI)

Unless stdin and stdout are both a terminal, every answer comes from flags or an
answers file, and a missing one fails with exit code 2 and the list of flags to add. The output
is then plain lines, and the programs' output goes straight to it, as CI logs need:

```bash
create-launchway acme-platform --github acme/acme-platform --codeowner @acme/platform \
  --alert-email aws-alerts@example.com --devops-profile acme-devops \
  --profile staging=acme-staging --account prod=later --yes

create-launchway acme-platform --environments dev,qa,staging,sandbox,prod \
  --approval qa …                     # qa needs approval too; prod always does

create-launchway acme-platform … --print-answers > answers.json   # review, then replay:
create-launchway --answers answers.json --yes
```

Without a terminal, production is the environment named `prod` or `production` (both, when
both are there), else the last one, which the summary points out. `--production <env>` chooses
another; an environment named like production can't be left out of production, so choosing
another while one is named `prod` fails with exit code 2. No other environment needs approval
unless `--approval <env>` names it.

Flags override an `--answers` file, each replacing what the file says for it: `--production`
replaces the file's production marks, and `--approval` replaces the file's approvals (the
production environments keep theirs). The file keeps each environment's `production` and
`approvalBefore`; a value it can't carry exactly, such as `"production": false`, is refused with
exit code 2.

Packages come from the registry in `npm_config_registry`, when it is set. Credentials are never
read: only the AWS config file (`~/.aws/config`, or `AWS_CONFIG_FILE`).

| Exit code | Meaning |
|---|---|
| 0 | Created (or the dry run, `--print-answers`, `--help` finished) |
| 1 | A check or a command failed, or creating was declined |
| 2 | An answer is missing or wrong; the message says which flag to add or change |
| 130 | Stopped with Ctrl+C at a question; nothing was created |
