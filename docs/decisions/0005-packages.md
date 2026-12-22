# 0005. Launchway's code lives in packages/ and is given the repository's config

- Status: Accepted
- Date: 2026-12-21

> **Note.** When this record was written, Launchway was developed in the same repository as its
> first deployment. The "This repository's part stays in `platform/`" item and the "Rollout"
> consequence describe that shared repository: in it, "this repository" is both Launchway's
> repository and a deployment. Every Launchway repository has its values in `platform/` in the
> same way; Launchway's own repository holds the packages.

## Context

Launchway will be published as npm packages and a CLI (design.md section 10), and this
repository stays the place where it is developed and tested. Until now the code to be published
was mixed with this repository's own values: the CDK patterns sat in `libs/ts/`, the account setup
and the pipelines read `platform/config` directly, and the generators, checks and release
commands found the repository by walking up from their own file. Published code can't do that:
in a repository created with Launchway it lives in `node_modules/`, and the values are that
repository's.

Options considered:

1. Keep the layout and copy the code into a separate repository when publishing. Two copies
   drift, and this repository would stop testing what is published.
2. Publish straight from the current folders. The packages would still import
   `platform/config`, so they could not run anywhere else.
3. Move the code to be published into `packages/`, one folder per package, and pass the
   repository's values to it. This repository keeps only its values and thin apps that pass them.

## Decision

Option 3.

- **`packages/<name>` is one npm package, `@launchway/<name>`**: `cdk-patterns`, `common` and
  `flags` (from `libs/ts/`), `config` (the types, the checks and `defineConfig`, from
  `platform/config`), `platform-shared` (from `platform/shared`), `accounts` and `pipelines`
  (the apps, stacks and scripts, from `platform/accounts` and `platform/pipelines`), and `nx`,
  `knowledge`, `repo-checks` and `release` (from `tools/`). In this repository they are
  workspace packages and run from source; building them for npm comes later.
- **This repository's part stays in `platform/`**: `platform/config` (`@platform/config`) holds
  the values in `environments.ts` and exports `config = defineConfig({ … })`, which checks them;
  `platform/accounts` and `platform/pipelines` are small apps that pass `config` to
  `accountsApp()` and `pipelinesApp()`, with the tests that pin this repository's values.
  `platform/pipelines/scripts/install-toolchain.sh` stays, because its checksums follow this
  repository's `.node-version` and `packageManager`. Nx project names, deploy units and pipeline
  names don't change.
- **Packages never import the repository.** The config is passed in: `launchwayApp()`,
  `launchwayDomainApp()`, `accountsApp()` and `pipelinesApp()` take `config` as a required
  option, and helpers such as `isProduction()` take the environment list. Commands find the
  repository from the current folder, `findRepoRoot(process.cwd())` (the nearest folder with
  `pnpm-workspace.yaml` and `nx.json`), and load its config with `loadRepoConfig(root)`, which
  imports `platform/config/index.ts`. A file that needs its own package's files still finds them
  from `import.meta`.
- **The boundaries check enforces it.** Packages are tagged `scope:launchway` and `type:lib`, or
  `type:tool` for `nx`, `knowledge`, `repo-checks` and `release`. A `scope:launchway` project may
  depend only on other `scope:launchway` projects, tools included; any project may depend on a
  Launchway library, none on a Launchway tool (`@launchway/nx`, `knowledge`, `repo-checks`,
  `release`, `create-launchway`: they are run as bins), and only `scope:platform` projects on
  `@launchway/accounts` and `@launchway/pipelines`. The same rules apply in a repository created
  with Launchway, where the packages are not projects but npm packages (Nx external nodes,
  `npm:@launchway/…`): the check reads the edges to them too, and knows them by package name.
- **Package tests use test values**, never this repository's accounts, emails or GitHub owner.
- **Generators write the dependency on a Launchway package through one function**
  (`launchwayDependencySpecifier` and `launchwayTsReference` in `packages/nx`), so moving from
  `workspace:*` to a published version changes one place.
- `packages/` has the platform owners in `CODEOWNERS`: a change reaches every repository.

## Consequences

- Easier: what will be published is visible and checked; a package can be tested without this
  repository's values; the generated infra code shows where the config comes from.
- Harder: an infra project now depends on `@platform/config` and passes `config`; every package
  test needs a test config.
- Some package tests still read this repository's files (the Python libraries in `libs/py`,
  `.github/workflows/deploy.yml`, the oasdiff binary): they move or get fixtures when the
  packages are built for npm.
- The pipelines' build step now runs the packages' bins, as a repository created with Launchway
  does: `launchway-pipeline unit-projects`, `launchway-check templates` and
  `launchway-pipeline copy-steps <output>`, which copies the Prepare and Deploy steps' scripts
  (`stacks-for.ts`, `change-sets.ts`, shipped as TypeScript sources) into the build output under
  the same names. Pipelines already deployed keep the old commands until `platform-pipelines`
  updates them.
- **Rollout.** A buildspec lives in the deployed pipeline, not in the commit it builds, so two
  kinds of mismatch must still build:
  - *An old buildspec, a new commit.* The first run of `platform-pipelines` after the move still
    runs the old paths, and fails if they are gone. For one release the old paths stay:
    `platform/pipelines/scripts/unit-projects.ts` and `tools/repo-checks/src/templates/main.ts`
    run the moved scripts, and `platform/pipelines/scripts/{stacks-for,change-sets}.ts` are full
    copies (the old build copies them into its output, where the Prepare and Deploy steps run
    them on their own), kept identical by `platform/pipelines/scripts/compatibility.test.ts`. They
    were removed on 2026-12-22, after `platform-pipelines` had deployed the new buildspecs and
    every pipeline had built and deployed the move's commit with them.
  - *A new buildspec, an old commit* (a revert, or a manual run of a commit from before the
    move). Each Build command that runs a bin falls back to the command from before the move when
    the commit installs no such bin (`binOrBeforeBins` in `packages/pipelines/src/buildspecs.ts`):
    `if [ -x node_modules/.bin/<bin> ]; then pnpm exec <bin> …; else <old command>; fi`. The
    old commands use the old paths, which every such commit has. The fallback stays while such a
    commit may still be built; it costs one test per command.
- Next: compiled builds and `publishConfig`, the preset and `create-launchway`, and
  `pnpm launchway update`.

## Well-Architected pillar favoured

Operational excellence: one copy of Launchway, tested in the repository that uses it, with its
boundary checked in CI. Nothing is traded away; the cost is more wiring in each infra project.
