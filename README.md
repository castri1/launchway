# Launchway

Launchway creates monorepos for deploying TypeScript and Python projects to AWS, set up so that
people and coding agents can work in them safely from the first commit.

```bash
npx create-launchway my-startup
```

It asks for the repository's name, its environments (for example `staging → prod`), the AWS
account of each, a region, the GitHub repository, the code owners, where alerts go and the
monthly budgets. It prints what the setup costs, then writes the repository. Nothing with a fixed
monthly cost is turned on.

## What a created repository contains

- **Code grouped by business domain:** `domains/<domain>/projects/<project>/` with an `app/` in
  TypeScript or Python and an `infra/` in TypeScript CDK, shared libraries in `libs/`, and event
  and API contracts that other domains may use.
- **Generators:** `pnpm new domain`, `pnpm new project … --kind api|worker --lang ts|python`,
  `pnpm new event`. Add `--example` to `create-launchway` for a worked example, the `orders`
  domain.
- **CDK patterns with secure defaults** (`@launchway/cdk-patterns`): authenticated APIs,
  validated request bodies, encryption, least-privilege grants, deletion protection and backups
  in prod, and `cdk-nag` on every stack.
- **Accounts and pipelines:** an account setup a person deploys from a laptop
  (`pnpm account:deploy`), and one AWS CodePipeline per project in a separate devops account,
  through each environment in order, with an approval before prod (`pnpm release:approve`).
- **Checks in one command**, `pnpm check`: format, lint, types, tests, CloudFormation synthesis,
  dependency boundaries between domains and projects, lockfile sources, breaking changes to
  OpenAPI documents and event schemas, and a knowledge catalog generated from the code.
- **Agent setup:** `AGENTS.md`, Claude Code settings that deny deploys and secret files, a
  Well-Architected review skill and an MCP server that answers from the knowledge catalog.
- **Updates:** `pnpm launchway update` raises every `@launchway/*` package together and applies
  each version's changes to the repository's own files.

The full design of a Launchway repository is in [`docs/design.md`](docs/design.md), and the
decisions behind it in [`docs/decisions/`](docs/decisions/README.md).

## Packages

| Package | What it is |
|---|---|
| `create-launchway` | `npx create-launchway`: asks the questions and creates the repository |
| `@launchway/nx` | The Nx plugin: the preset for new repositories, the generators and `launchway update` |
| `@launchway/cdk-patterns` | CDK patterns and `launchwayApp()` |
| `@launchway/config` | The config types and checks (`defineConfig`) |
| `@launchway/accounts`, `@launchway/pipelines` | The account setup and the pipelines |
| `@launchway/release` | Release status, approval, compute and affected-units commands |
| `@launchway/repo-checks` | `pnpm check`'s repository checks and target runner |
| `@launchway/knowledge` | The knowledge catalog and its MCP server |
| `@launchway/common`, `@launchway/flags`, `@launchway/platform-shared` | Shared libraries |

All twelve are released together at one version.

## Developing Launchway

You need Node.js (`.node-version`), pnpm (`packageManager` in `package.json`), uv and gitleaks.

```bash
pnpm install
uv sync --locked
pnpm check          # lint, types, tests, repository checks, and the packed packages installed and tried
pnpm e2e            # publishes the packages to a local registry and creates and checks repositories
```

`AGENTS.md` describes the layout, the commands and the rules for changes, and
[`CONTRIBUTING.md`](CONTRIBUTING.md) how to send one. Releases are described in
[`dev/release/README.md`](dev/release/README.md).

## License

[MIT](LICENSE)
