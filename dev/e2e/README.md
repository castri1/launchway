# `pnpm e2e`: end-to-end test of Launchway's packages

Design.md section 10 asks for it: "CI creates a new repository in a temporary folder and runs
every generator, then the checks and the CloudFormation build. A version is only published if
all of it passes." `npx create-launchway` and `launchway update` install packages by name and
version from a registry, so this test publishes to a real one: a local Verdaccio that lives
only for the run.

```bash
pnpm e2e                          # every scenario
pnpm e2e --only install           # one scenario (and the ones it starts from)
pnpm e2e --only create,update     # several
pnpm e2e --list                   # the scenarios and what each needs
pnpm e2e --keep                   # keep the work folder after a success
pnpm e2e --log /tmp/e2e.log       # the full log somewhere else
```

It is for developing Launchway only: it is not part of `pnpm check`, and nothing in `dev/` is
published. CI runs it on every change except one that only touches Markdown files
(`.github/workflows/e2e.yml`), and uploads the log when it fails.

## What it does

1. **Registry** (`registry.ts`, `verdaccio.yaml`): starts Verdaccio, a pinned devDependency, with
   its storage in a new folder in the OS temp folder. `@launchway/*` and `create-launchway` exist
   only there; every other package is read from npmjs through it.
2. **Publish** (`publish.ts`): checks out HEAD in a temporary `git worktree`, installs, builds
   every package, sets them all to `0.0.1-e2e.<run>.1` with `nx release version` (the lockstep
   group in `nx.json`), packs each with `pnpm pack` and publishes the tarballs with
   `dev/release/publish.ts`, dependencies first: the same code the publish workflow runs
   (`dev/release/README.md`), so every e2e run tests it. Only pnpm packs: it applies
   `publishConfig` and writes the exact versions for `catalog:` and `workspace:*`.
   **Uncommitted changes are not published**: commit first (the run warns when `packages/` has
   any). The real working tree is never touched; the worktree is removed at the end.
3. **Scenarios** (`scenarios/`): each runs in its own folder, then a summary prints each one's
   outcome and time. The exit code is 1 if anything failed.
4. **Clean-up**: Verdaccio and every command are stopped (process groups, also on Ctrl-C; for a
   command that times out, also its descendants in other sessions, such as the processes in a
   pseudo-terminal), the worktree is removed, and the work folder is removed after a success
   (kept after a failure).

The versions are prereleases of 0.0.1, not 0.0.0: `0.0.0-…` sorts below 0.0.0, and
`nx migrate` reads such a version as 0.0.0, so it would not see an update between two of them.

## Scenarios

| Scenario | Needs | What it proves |
|---|---|---|
| `install` | | A new project installs every package from the registry with the generated repositories' supply-chain rules (3-day `minimumReleaseAge`, strict, Launchway excluded), gets exactly this run's version, and every bin answers `--help`. Without the exclusion the install is refused. |
| `generators` | | A minimal Nx workspace runs `launchway new domain demo --dry-run` from the installed `@launchway/nx`, which writes nothing. |
| `dry-runs` | create-launchway | `create-launchway … --dry-run` writes nothing; with flags missing and no terminal it exits 2 and names the flags. |
| `create` | create-launchway, preset | `npx create-launchway e2e-repo --yes` with every flag (staging and prod, fake account IDs, example.net emails, `--skip-sign-in-check`) makes a repository without domains whose catalog pins this version, and `pnpm check` passes in it. create-launchway's ending is at most 15 lines of at most 80 columns. |
| `github-setup` | create-launchway, preset (after `create`) | That repository has `NEXT-STEPS.md` (committed) and the `github:setup` script; `pnpm github:setup` without a terminal refuses, and `pnpm github:setup --dry-run`, with a fake `gh` script first on PATH, prints its three steps, makes only read-only `gh` calls and changes no file. Nothing reaches GitHub. |
| `all-generators` | create-launchway, preset (after `create`) | In a clone of that repository, every generator combination (a domain, an event, api and worker in TypeScript and Python, a worker on another domain's event, dry runs) and the failures they must report, then `pnpm knowledge` and `pnpm check`. |
| `update` | update, create-launchway, preset (after `create`) | Publishes `….2` with a fixture migration that writes `.launchway/e2e-update.txt`; in the `create` repository `pnpm launchway update --to <v2> --dry-run` writes nothing, the update moves the catalog, installs the new version, runs the migration and removes `migrations.json`, `pnpm check` passes, and once that is committed, a second update reports it is up to date and changes nothing. |
| `example` | create-launchway, preset | `create-launchway --example` adds `domains/orders`. With the packages installed from the registry, the knowledge catalog gives every suppression a `declaredAt` that doesn't depend on the machine, and Launchway's Python libraries (`libs/py`) import and pass their tests. Then a `suppress()` call added to a stack file is declared there in the catalog, `launchway-flags` added to the Python worker is in its synthesized bundle, and `pnpm check` passes. |
| `terminal` | create-launchway, preset (after `example`) | In that repository, run as a person would in a terminal: in a pseudo-terminal (`script`), without `CI` or the variables by which Vitest detects a CI service or an AI agent, and uncached. First it checks that Vitest would watch by default there; then `pnpm check` and `pnpm test @platform/config` must exit (Vitest's watch mode made them wait forever in 0.1.0 to 0.3.0), and `pnpm exec vitest` in `platform/config` must still watch, for a person who wants it. |
| `production` | create-launchway, preset | `create-launchway --environments dev,staging,sandbox,prod --approval staging` writes `production: true` and `approvalBefore: true` on prod, `approvalBefore: true` on staging and neither on sandbox, the repository's own test pins them, and `pnpm check` passes. |

The fast ones (`install`, `generators`) take about 25 seconds together, registry and publish
included, with pnpm's store warm. The others each create a repository and run its full
`pnpm check`: the whole run took about two minutes on a developer's machine with pnpm's store
and uv's cache warm, and takes longer on a CI runner that starts cold.

## How skipped scenarios start running

A scenario whose feature is not in the published commit is reported as **SKIPPED** with the
reason (never as passed). The features are found in the worktree of HEAD:

- `create-launchway`: a package named `create-launchway` in `packages/` with a
  `create-launchway` bin.
- `preset`: a `preset` generator in `packages/nx/generators.json`.
- `update`: an `"nx-migrations"` field in `packages/nx/package.json` naming a migrations file
  that exists (after the build, so a file copied into `dist/` counts). The fixture migration is
  added to that file.

When the work that adds a feature lands, its scenarios run without any change here. A scenario
that starts from another (`after`) is skipped when that one did not pass.

## Isolation

Nothing in a scenario can reach AWS or a real registry account:

- Every command gets a fake `HOME` with a git identity, a fake AWS config (`AWS_CONFIG_FILE`:
  profiles with fake account IDs and no SSO token cache) and an empty credentials file;
  `AWS_EC2_METADATA_DISABLED=true`; and `AWS_ENDPOINT_URL=http://127.0.0.1:9`, so even an
  unexpected AWS call goes nowhere. Every other `AWS_*` variable, and any token (`NPM_TOKEN`,
  `GITHUB_TOKEN`, …), is removed; a command whose environment still has one is refused.
- `pnpm_config_registry` and `npm_config_registry` point at the local registry, and `CI=true`
  (except in the `terminal` scenario, which removes it to run commands as a person would).
- pnpm's store and uv's cache and Pythons are this machine's, so installs stay fast.

Only this run can publish to the registry, and it talks only to its own registry:

- Verdaccio runs through its programmatic API (`verdaccio-server.ts`), listening on a port the
  OS chooses, and reports the port over IPC: no other program can take the port between choosing
  and listening.
- Publishing needs a login. Before Verdaccio starts, `registry.ts` writes its htpasswd file with
  one user and a random password, and the config forbids registering anyone else
  (`max_users: -1`). The run logs in, checks with `/-/whoami` that the instance accepts that
  token, and gives the token only to `pnpm publish`, in an `.npmrc` (mode 0600) in the
  registry's temporary folder. The password and token are never logged.
- `@launchway/*` and `create-launchway` can be published only by that user; other packages
  cannot be published at all (so nothing can shadow an npmjs package). No web interface, no
  audit endpoint, no CORS headers.
