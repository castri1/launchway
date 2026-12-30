<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-dark.svg">
    <img alt="Launchway: secure, agent-friendly AWS monorepos. One command: npx create-launchway my-platform" src="docs/assets/banner-light.svg" width="100%">
  </picture>
</p>

<p align="center">
  <b>Launchway creates monorepos for deploying TypeScript and Python projects to AWS,</b><br>
  set up so that people and coding agents can work in them safely from the first commit.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/create-launchway"><img alt="npm version of create-launchway" src="https://img.shields.io/npm/v/create-launchway?logo=npm&label=npm&color=cb3837"></a>
  <a href="https://github.com/castri1/launchway/actions/workflows/checks.yml?query=branch%3Amain"><img alt="checks workflow on main" src="https://img.shields.io/github/actions/workflow/status/castri1/launchway/checks.yml?branch=main&label=checks&logo=githubactions&logoColor=white"></a>
  <a href="https://www.npmjs.com/package/create-launchway#provenance"><img alt="Published with npm provenance (SLSA v1)" src="https://img.shields.io/badge/provenance-SLSA%20v1-6f42c1"></a>
  <a href="https://nodejs.org/en/download"><img alt="Node.js version" src="https://img.shields.io/node/v/create-launchway?logo=nodedotjs&logoColor=white&color=339933"></a>
  <a href="docs/design.md#4-tooling"><img alt="Apps in TypeScript or Python" src="https://img.shields.io/badge/TypeScript%20%7C%20Python-3178c6?logo=typescript&logoColor=white"></a>
  <a href="https://docs.aws.amazon.com/cdk/v2/guide/home.html"><img alt="Infrastructure in AWS CDK v2" src="https://img.shields.io/badge/AWS%20CDK-v2-ff9900"></a>
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-3da639"></a>
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#what-you-get">What you get</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#built-for-coding-agents">For agents</a> ·
  <a href="#docs">Docs</a> ·
  <a href="#contributing">Contributing</a>
</p>

---

## Quick start

```bash
npx create-launchway my-platform    # asks what it needs, shows the costs, writes ./my-platform
cd my-platform
pnpm check                          # lint, types, tests, synth with cdk-nag, repository checks
pnpm github:setup                   # creates the GitHub repository, pushes, protects main
```

<p align="center">
  <img alt="create-launchway in a terminal, shortened: pick the environments; pick each account's AWS profile, the likely match first; an expired AWS sign-in shows the aws sso login command, then retry; the summary of the answers; the repository created with its first commit." src="docs/assets/cli-demo.svg" width="100%">
</p>

`create-launchway` asks only what it can't know: the environments (`staging → prod` by default,
or your own ordered list), which one is production and which others need an approval, the AWS account of devops and of each environment (picked from the
profiles in `~/.aws/config`, or left for later), the region, the GitHub repository, the code
owners, where alerts go and the monthly budgets. It prints what each account costs and asks
before it writes anything. It ends with five short next steps; every one of them, with the
commands for your accounts, is in the new repository's `NEXT-STEPS.md` (delete it once they are
done). `pnpm github:setup` puts the repository on GitHub and protects `main`, asking before each
step; then a person sets up the accounts from a laptop.

| Flag | What it does |
|---|---|
| `--dry-run` | Shows the summary and the commands it would run; writes nothing |
| `--environments <list>` | The environments in deployment order, such as `dev,qa,staging,sandbox,prod` |
| `--production <env>`, `--approval <env>` | Which environment is production (default: the one named `prod` or `production`, else the last), and other environments that need an approval before they deploy |
| `--example` | Adds the `orders` example domain: a TypeScript API and a Python worker sharing one event |
| `--print-answers`, `--answers <file>`, `--yes` | Save the answers, review them, replay them without prompts (agents, CI) |
| `--verbose` | Also shows AWS's and GitHub's own messages, each command, and the dry run's files |
| `--help` | Every flag |

**You need** Node.js 26 or later, [pnpm](https://pnpm.io/installation),
[uv](https://docs.astral.sh/uv/), git, the [AWS CLI](https://aws.amazon.com/cli/) with an IAM
Identity Center (SSO) profile in `~/.aws/config` for each account you already have, and
[gitleaks](https://github.com/gitleaks/gitleaks) for the pre-commit hook. The [GitHub CLI](https://cli.github.com/) lets
`create-launchway` check the GitHub repository, and `pnpm github:setup` create and protect it.

> [!NOTE]
> Launchway is at version 0.x. Repositories it creates have been deployed for real to a devops
> and a staging account ([what has been tested](docs/design.md#12-what-has-been-tested)). The SQL
> database, frontend and site patterns are designed but not built yet.

## What you get

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>🗂️ Domains and projects</h3>
      Code grouped by business domain. Each project has an <code>app/</code> in TypeScript or
      Python and an <code>infra/</code> in TypeScript CDK. Generators create domains, projects and
      events that pass the checks: <code>pnpm new project billing invoice-api --kind api --lang python</code>.
    </td>
    <td width="50%" valign="top">
      <h3>🚀 One pipeline per project</h3>
      Each project deploys on its own through an AWS CodePipeline in a separate devops account,
      through your environments in order. A merge starts only the pipelines it affects. Prod
      deploys exactly the change sets a person approved.
    </td>
  </tr>
  <tr>
    <td valign="top">
      <h3>🛡️ Secure CDK patterns</h3>
      <code>@launchway/cdk-patterns</code>: APIs that require authentication, validated request
      bodies, encryption, permissions only from <code>grant…</code> methods, deletion protection and
      backups in prod. <code>cdk-nag</code> runs on every stack; a suppression needs a written reason.
    </td>
    <td valign="top">
      <h3>💸 Nothing that costs money is turned on</h3>
      NAT is off, every optional security module is off, no hosted zone is created. Anything with
      a fixed monthly cost is a switch in <code>platform/config</code>, shown with its estimated cost
      and approved by the platform owners. Every account gets a budget alert.
    </td>
  </tr>
  <tr>
    <td valign="top">
      <h3>✅ Checks that explain the fix</h3>
      <code>pnpm check</code> runs format, lint, types, tests, synthesis, dependency boundaries
      (TypeScript and Python), lockfile sources, breaking changes to OpenAPI documents and event
      schemas, and the CloudFormation checks. Each failure says how to fix it.
    </td>
    <td valign="top">
      <h3>🤖 Built for coding agents</h3>
      Layered <code>AGENTS.md</code> files, one command per task, a knowledge catalog generated from
      the code with an MCP server that answers from it, and Claude Code settings that deny deploys
      and secret files.
    </td>
  </tr>
  <tr>
    <td valign="top">
      <h3>🏗️ Accounts set up safely</h3>
      A person runs <code>pnpm account:deploy</code> from a laptop. It finds the AWS profile by
      account ID, stops unless the working tree is a clean <code>main</code> equal to
      <code>origin/main</code>, shows the changes and the fixed costs, and asks. A security
      baseline is always on; WAF, CloudTrail, GuardDuty and others are switches.
    </td>
    <td valign="top">
      <h3>🚩 Feature flags and safe releases</h3>
      One AppConfig application per domain, changed by a pull request to <code>flags.json</code>.
      Readers in TypeScript and Python fall back safely when AppConfig is unreachable.
      <code>pnpm release:status</code> shows where a commit has reached.
    </td>
  </tr>
  <tr>
    <td valign="top">
      <h3>🔐 Supply chain guarded</h3>
      gitleaks before every commit and on every pull request, GitHub Actions pinned to commits,
      dependencies only from npm and PyPI with integrity hashes, and Launchway itself published from
      CI with npm provenance.
    </td>
    <td valign="top">
      <h3>🔄 Updates that arrive as a pull request</h3>
      Launchway's code is versioned npm packages, not copied files. <code>pnpm launchway update</code>
      raises every <code>@launchway/*</code> package together and applies each version's changes to
      the repository's own files, for you to review.
    </td>
  </tr>
</table>

## How it works

### The repository it creates

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/repository-dark.svg">
  <img alt="A Launchway repository: domains hold projects, each with an app and CDK infrastructure; platform holds the config, the account setup and the pipelines; libs holds code shared by every domain; Launchway's packages come from npm." src="docs/assets/repository-light.svg" width="100%">
</picture>

```
my-platform/
├─ domains/<domain>/
│  ├─ infra/                 # resources the whole domain shares, feature flags (flags.json)
│  ├─ libs/contracts/        # event schemas: the only code other domains may import
│  └─ projects/<project>/
│     ├─ app/                # TypeScript or Python
│     └─ infra/              # CDK (TypeScript)
├─ libs/ts/  libs/py/        # code shared by every domain
├─ sites/                    # one folder per site
├─ platform/
│  ├─ config/                # environments.ts: accounts, stages, cost switches
│  ├─ accounts/              # account setup, deployed from a laptop by a person
│  └─ pipelines/             # one CodePipeline per deploy unit, in the devops account
├─ docs/                     # launchway/ (the design), decisions/, catalog/
└─ AGENTS.md  CLAUDE.md  .mcp.json
```

Projects never import other projects, and domains never import other domains, except a domain's
`libs/contracts`. Other domains reach a domain's data only through its APIs and its events, on
the account's shared EventBridge bus. `pnpm check:boundaries` enforces the import rules on the
Nx graph, for TypeScript and Python alike.

The `--example` flag builds the `orders` domain with the same generators you use afterwards:

```bash
pnpm new domain orders
pnpm new event orders OrderCreated --producer orders-api
pnpm new project orders orders-api --kind api --lang ts
pnpm new project orders invoice-worker --kind worker --lang python --event OrderCreated
```

### How a change reaches AWS

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/pipeline-dark.svg">
  <img alt="How a change reaches AWS: a pull request passes the checks and a code-owner review and is merged; deploy.yml starts only the affected pipelines in the devops account, pinned to the merged commit. Each pipeline builds once, deploys to staging, then prepares prod change sets, waits for a person to approve them, and deploys exactly those." src="docs/assets/pipeline-light.svg" width="100%">
</picture>

1. **Pull request.** `pnpm check` and a gitleaks scan run as checks, and `CODEOWNERS` asks the
   right owners to review.
2. **Merge.** `.github/workflows/deploy.yml` asks Nx which deploy units the change affects,
   including projects that use a changed library, and starts only those pipelines, pinned to the
   commit. GitHub can only start pipelines: it has no access to staging or prod.
3. **Build once.** Each pipeline runs lint, types and tests, synthesizes the templates for every
   environment and runs `cdk-nag`. That one result is what every environment deploys.
4. **Staging, then prod.** Each stage assumes roles in its own account only. Before prod,
   `Prepare` creates the CloudFormation change sets, a person reviews and approves them with
   `pnpm release:approve`, and `Deploy` executes exactly those change sets.

Changes that span projects are made safe to deploy in any order, and a feature flag turns the
feature on once every piece is live ([design, section 6](docs/design.md#changes-that-span-several-projects)).

## Built for coding agents

A Launchway repository is meant to be worked on by agents as comfortably as by people.

- **Instructions in layers.** A root `AGENTS.md` (with a `CLAUDE.md` that points to it) and one
  per domain, so an agent reads only what applies to the part it is changing.
- **One command per task, the same everywhere:** `pnpm check`, `pnpm test <project>`,
  `pnpm synth <project>`. Every Launchway command has `--help` and works without prompts; the
  generators, `create-launchway` and `pnpm launchway update` have `--dry-run`.
- **A knowledge catalog** (`docs/catalog/`), generated from the code by `pnpm knowledge`: every
  domain, project, route, event, table, queue, function and owner. The `launchway` MCP server in
  `.mcp.json` answers from it: `list_domains`, `describe_project`, `find_event`, `who_owns`,
  `search`.
- **Guardrails.** Agents never deploy (only pipelines do), never approve prod, never turn on
  anything that costs money without a person's explicit yes, and never read secrets. The Claude
  Code settings deny deploy commands and secret files, and turn on AWS's agent plugin.
- **Well-Architected as the design philosophy:** the six pillars guide the design of whatever
  is built, supported by pattern defaults, `cdk-nag` on every build, and a
  `/well-architected <project>` skill for reviews before a first prod release.

## Docs

| Topic | Where |
|---|---|
| The whole design, and the decisions in one table | [`docs/design.md`](docs/design.md#2-decisions) |
| Layout, shared code and dependency rules | [Section 3](docs/design.md#3-repository-layout) |
| Environments, accounts, network, entry points, events | [Section 5](docs/design.md#5-account-setup) |
| Security controls and what costs money | [Security controls](docs/design.md#security-controls), [What costs money](docs/design.md#what-costs-money) |
| Pipelines, approvals and changes across projects | [Section 6](docs/design.md#6-pipelines) |
| Shared CDK patterns and their secure defaults | [Section 7](docs/design.md#7-shared-patterns) |
| Working with agents and the knowledge model | [Section 9](docs/design.md#9-working-with-agents) |
| The CLI: what it asks, how it is built, updates | [Section 10](docs/design.md#10-launchway-the-cli) |
| Decision records | [`docs/decisions/`](docs/decisions/README.md) |
| How Launchway was built | [`docs/history.md`](docs/history.md) |

Every repository Launchway creates gets its own copy of the design and the decision records in
`docs/launchway/`, refreshed by `pnpm launchway update`.

### Packages

All twelve packages are released together, at one version.

| Package | What it is |
|---|---|
| [`create-launchway`](https://www.npmjs.com/package/create-launchway) | `npx create-launchway`: asks the questions and creates the repository |
| [`@launchway/nx`](https://www.npmjs.com/package/@launchway/nx) | The Nx plugin: the preset for new repositories, the generators and `launchway update` |
| [`@launchway/cdk-patterns`](https://www.npmjs.com/package/@launchway/cdk-patterns) | CDK patterns and `launchwayApp()` |
| [`@launchway/config`](https://www.npmjs.com/package/@launchway/config) | The config types and checks (`defineConfig`) |
| [`@launchway/accounts`](https://www.npmjs.com/package/@launchway/accounts), [`@launchway/pipelines`](https://www.npmjs.com/package/@launchway/pipelines) | The account setup and the pipelines |
| [`@launchway/release`](https://www.npmjs.com/package/@launchway/release) | Release status, approval, compute and affected-units commands |
| [`@launchway/repo-checks`](https://www.npmjs.com/package/@launchway/repo-checks) | `pnpm check`'s repository checks and target runner |
| [`@launchway/knowledge`](https://www.npmjs.com/package/@launchway/knowledge) | The knowledge catalog and its MCP server |
| [`@launchway/common`](https://www.npmjs.com/package/@launchway/common), [`@launchway/flags`](https://www.npmjs.com/package/@launchway/flags), [`@launchway/platform-shared`](https://www.npmjs.com/package/@launchway/platform-shared) | Shared libraries |

## Contributing

Contributions are welcome. [`CONTRIBUTING.md`](CONTRIBUTING.md) explains how to send one, and
[`AGENTS.md`](AGENTS.md) describes this repository's layout, commands and rules, for people and
coding agents alike. To work on Launchway you need Node.js (`.node-version`), pnpm
(`packageManager` in `package.json`), uv and gitleaks:

```bash
pnpm install
uv sync --locked
pnpm check          # lint, types, tests, repository checks; packs and tries every package
pnpm e2e            # publishes to a local registry, then creates and checks repositories
```

Releases are described in [`dev/release/README.md`](dev/release/README.md).

## Security

Please report security problems privately, as described in [`SECURITY.md`](SECURITY.md).

## License

Launchway is released under the [MIT license](LICENSE).
