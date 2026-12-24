# @launchway/nx

Launchway's Nx plugin: the generators behind `pnpm new` (design.md sections 9 and 10). Each one
creates a piece of the repository the way `domains/orders` is built, so the result passes
`pnpm check` with no hand edits once the catalog is regenerated.

```bash
pnpm new domain <domain> [--owners "@org/team"]
pnpm new event <domain> <EventName> [--producer <project>] [--description "…"]
pnpm new project <domain> <name> --kind api|worker --lang ts|python [--event [<domain>/]<EventName>]
```

`pnpm new <generator> …` runs `nx g @launchway/nx:<generator> …` (`src/cli.ts`); both work, and so
does the package's bin, `launchway new <generator> …`.
Every generator:

- takes `--dry-run`, which lists the files it would create or change and writes nothing;
- asks no questions when its options are given (and never without a terminal: a missing option
  fails instead);
- describes its options in `src/<generator>/schema.json`, which agents can read;
- fails with a message that says what is wrong and what to run instead (unknown domain or
  event, a name already taken, a name that breaks the repository's rules);
- after writing, runs what makes the result consistent (`pnpm install`, `uv lock` and
  `uv sync --locked` for Python, the contracts' generate script for an event, Biome and Ruff
  formatting), then prints the next steps: `pnpm knowledge`, then `pnpm check`.

## Updating a repository

In a repository created with Launchway, `pnpm launchway update [--to <version>] [--dry-run]
[--yes]` raises every `@launchway/*` package to a new version together, installs it and runs the
version's migrations, which patch the files the repository owns; the changes stay uncommitted for
review. How it works, and how to write a migration: [MIGRATIONS.md](MIGRATIONS.md).

## Setting up GitHub

In a new repository, `pnpm github:setup [--dry-run] [--yes]` (the package's bin:
`launchway github setup`, `src/github/`) puts the repository named in `devops.github` of
`platform/config/environments.ts` on GitHub and protects its `main`, with the GitHub CLI
(`gh`, signed in). It finds the repository from the current folder and loads its config like
the other commands, then does three steps, each explained and confirmed first, each skipped
when already done:

1. **Create the repository and push**: `gh repo create <owner>/<repo> --private --source .
   --push` when it doesn't exist; an empty one gets the remote and the push; one that already
   holds this folder's `main` gets only the remote; anything else is left alone.
2. **Trust its numeric IDs**: when the repository's OIDC tokens use GitHub's immutable subject,
   writes `devops.github.ids` (only that entry of the file changes), formats the file with Biome,
   checks them by loading the config again (or puts the file back), commits it ("Trust the
   repository's numeric IDs") and pushes, before `main` is protected; only when local `main` is
   GitHub's `main` plus that commit.
3. **Protect `main`**: creates the ruleset `main` from `MAIN_RULESET_JSON` (`@launchway/config`).
   An existing one is compared; it is updated only on a person's yes, never with `--yes`
   (which reports the difference as a step left to do, exit code 1). A
   GitHub plan that refuses rulesets on a private repository is explained, not shown as an
   HTTP 403.

`--dry-run` runs only read-only `gh` and `git` commands; `--yes` asks nothing; without a
terminal one of them is required (exit code 2). It talks only to github.com, never calls AWS, never shows
`gh auth status`'s output, never force-pushes and never deletes. Every command goes through an
injected runner, so the tests (`src/github/setup.test.ts`) use a fake `gh` and `git`. Why it
lives here: decision 0012.

## What each generator writes

| Generator | Creates | Also changes |
|---|---|---|
| `domain` | `domains/<d>/AGENTS.md`, `CLAUDE.md`; `libs/contracts` (TypeScript package, Python package `<d>-contracts`, `events/` with no events yet, the generate script); `infra/` (`launchwayDomainApp`, `DomainFlags`, empty `flags.json`) | root `tsconfig.json` references, `pyproject.toml` (uv member, Ruff first-party `<d>_*`), `uv.lock`, `pnpm-lock.yaml`, `.github/CODEOWNERS` (`/domains/<d>/`, default owners those of `/platform/`) |
| `event` | `domains/<d>/libs/contracts/events/<kebab-name>.schema.json` (a stable `id` and `occurredAt`; source `<d>.<producer>`) and its generated TypeScript and Python types | the contracts' `src/index.ts` and Python `__init__.py` exports |
| `project` | `domains/<d>/projects/<name>/` with `app/`, `infra/` and a README with Well-Architected notes | root `tsconfig.json` references (TypeScript) or `pyproject.toml` members and `uv.lock` (Python), `pnpm-lock.yaml`, the project table of `domains/<d>/AGENTS.md` |

Projects:

- **api**: a `ProjectApi` at base path `<d>/<name>` with one route, `GET /health`, behind IAM
  authorization; its handler and tests; `openapi.yaml` (servers path `/<d>/<name>`); and
  `openApiSchema()` in the infra for validating request bodies against it.
- **worker**: a `QueueWorker` fed by an `EventSubscription` to one contract event; the handler
  validates each event against the contract and reports partial batch failures. `--event` is
  `EventName` in the project's domain or `<domain>/EventName` in another one (a domain's
  contracts are the one thing other domains may import).

The infra is a new deploy unit (`<name>-infra`, or `<d>-infra` for a domain), so its pipeline
appears with no further change (`packages/platform-shared/src/deploy-units.ts`).

## The preset: a new repository

`create-launchway` runs `nx g @launchway/nx:preset --answers=<file> --no-interactive` in the
folder it made (where it put only `package.json` and `pnpm-workspace.yaml`, and installed `nx`
and `@launchway/nx`). The answers are `LaunchwayAnswers` from `@launchway/config`, checked with
`validateAnswers()`; every problem is reported at once. The preset writes the whole repository:

- **Templates** (`src/preset/files/`, read by `src/preset/templates.ts`): every file a new
  repository gets whatever the answers, in its final form, named `<path>.template` so this
  repository's tools leave them alone: tooling, `AGENTS.md`, `CLAUDE.md`, `.claude/`, the
  workflows, the platform apps and their READMEs, `package.json`, `pnpm-workspace.yaml`,
  `pyproject.toml`, `tsconfig.json`, `docs/decisions/` (README and 0001) and
  `docs/launchway/` (README, `accounts.md`, `pipelines.md`). The preset fills in only four
  tokens: `{{name}}` (package.json), `{{owners}}` (CODEOWNERS), `{{date}}` (record 0001) and
  `{{version}}` (every `@launchway/*` in the catalog: the preset's own version). To change what
  new repositories get, change the template.
- **Launchway's design and decisions** (`src/preset/docs.ts`): `docs/design.md` (without the
  example's details, the phases, the resolved questions and what has been tested) and every
  decision record from 0002, into `docs/launchway/`.
- **Files from the answers** (`src/preset/root-files.ts`, `src/preset/next-steps.ts`,
  `src/preset/environments.ts`): `README.md` (the first steps), `NEXT-STEPS.md` (every step to
  the first deploy, with the repository's accounts and commands; deleted once done) and
  `platform/config/environments.ts`, rendered from `configFromAnswers()`, with its test.
- With `example: true`, the orders example through the `domain`, `event` and `project`
  generators.

Then it starts a git repository if the folder isn't one (lefthook needs it), installs (pnpm,
uv), installs oasdiff, formats and writes the knowledge catalog. It refuses a folder that already
holds any file it would write (other than `package.json`, `pnpm-workspace.yaml` and `nx.json`),
and keeps `overrides` already in `pnpm-workspace.yaml` (it never writes any itself).

Run from source here, the preset reads the templates and this repository's `docs/`. The package
can't read `docs/`, so its build stores those documents in `dist/preset/reference.json`
(`dev/preset-reference.ts`) and copies the templates beside the compiled preset; nothing else
outside this package is read. `src/preset/templates.test.ts` keeps the tooling the templates
share with this repository (`.editorconfig`, `biome.json`, `lefthook.yml`, `CLAUDE.md`,
`install-toolchain.sh`…) byte for byte equal to it, and the catalog's versions equal to its
catalog, and compares the preset's whole output for fixed answers with
`fixtures/preset-output.txt`: after an intended change, update it with
`pnpm exec vitest run -u src/preset/templates.test.ts` (from this folder) and review its diff.
`node dev/try-preset.ts` packs every package, creates repositories with the preset in a
temporary folder (two environments; the example, then one more project) and runs `pnpm check`
in each. See
decisions [0008](../../docs/decisions/0008-preset.md) and
[0010](../../docs/decisions/0010-templates-in-launchway-nx.md).

## Layout

```
generators.json            the generators, for Nx: the compiled code in dist/ (Nx finds the
                           source in src/ when the plugin is in the workspace, not node_modules)
src/cli.ts                 pnpm new → nx g
src/bin/launchway.ts       the `launchway` bin: `launchway new …` runs src/cli.ts,
                           `launchway update …` runs src/update/main.ts, `launchway github …`
                           runs src/github/main.ts
src/update/                launchway update: raises every @launchway/* package and runs the
                           migrations (MIGRATIONS.md)
src/github/                launchway github setup (pnpm github:setup): the repository on GitHub,
                           its numeric IDs, the ruleset for main
src/migrations/            helpers for the migrations, and the migrations, by version
migrations.json            the migrations, for Nx (nx-migrations in package.json)
src/<generator>/           generator.ts, schema.json, tests, files/ (EJS templates, *.template)
src/preset/                the preset: files/ (the templates, *.template, with {{tokens}}),
                           templates.ts, docs.ts (Launchway's docs/), root-files.ts,
                           next-steps.ts and environments.ts (from the answers)
fixtures/preset-output.txt the preset's output for fixed answers (templates.test.ts)
src/shared/                names, the files every generator updates, events, post-write steps,
                           prose wrapping for rendered Markdown
```

## Tests

```bash
pnpm test @launchway/nx                    # unit tests on an in-memory tree
pnpm e2e --only all-generators            # every generator in a repository created with the
                                           # packed packages, then pnpm knowledge and pnpm check
                                           # (dev/e2e, local registry; slow)
node dev/try-update.ts                     # launchway update end to end, against a local
                                           # Verdaccio (MIGRATIONS.md)
```
