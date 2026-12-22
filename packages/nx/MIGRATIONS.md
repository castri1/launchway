# Migrations: how a Launchway release changes repositories

For people developing Launchway. A repository created with Launchway gets Launchway's code as
npm packages (`@launchway/*`, all released together under one version number) and owns the files
the preset wrote once: `AGENTS.md`, the workflows, `platform/config`, `pnpm-workspace.yaml`,
`nx.json`, `biome.json`… When a release needs one of those files changed, it ships a
**migration**: an Nx migration in `@launchway/nx` that `launchway update` runs (design.md
section 10).

## What `launchway update` does

`pnpm launchway update [--to <version>] [--dry-run] [--yes]`, in a repository created with
Launchway (`src/update/update.ts`):

1. Refuses a dirty working tree, so the update is one change to review. Reads the current
   version from the catalog entry of `@launchway/nx` in `pnpm-workspace.yaml`; the target is
   `--to`, or the latest `@launchway/nx` on the registry the repository uses (`pnpm view`). Says
   so and stops when they are equal; refuses to go back.
2. `pnpm exec nx migrate @launchway/nx@<version>`: Nx raises `@launchway/nx` and every package in
   its `nx-migrations.packageGroup` (package.json) in the catalog, keeping comments and order, and
   writes the migrations between the two versions into `migrations.json`. Any `@launchway/*`
   catalog entry Nx missed is raised too, with a note: the packages are released together.
3. `pnpm install`, which updates `pnpm-lock.yaml`. pnpm's `minimumReleaseAge` would refuse a
   release younger than three days, so the repository must have `"@launchway/*"` in
   `minimumReleaseAgeExclude`; the update checks it first and says how to add it.
4. `pnpm exec nx migrate --run-migrations --agentic=false`, when `migrations.json` lists any.
   `--agentic=false` is required: inside an AI agent Nx 24 otherwise hands the run to the agent
   and migrates nothing. Nx runs `pnpm install` again when a migration changed the dependencies.
5. `uv lock` when `pyproject.toml` changed, then `pnpm format`.
6. Deletes `migrations.json` (running `--run-migrations` again would run the migrations again),
   and prints the old and new version, the migrations applied with their descriptions,
   `git status --short`, the manual steps the migrations returned, and what to do next: run
   `pnpm check`, review, open a pull request.

`--dry-run` does steps 2 to 5 in a temporary `git worktree` of HEAD (after
`pnpm install --frozen-lockfile` there), prints `git diff --stat` and the migrations, and removes
the worktree, even when a step fails. `--yes` skips the question before files change; without a
terminal it is required. Every command goes through an injectable runner, so the tests replace
it (`src/update/update.test.ts`).

## When a change needs a migration

A change to `packages/` needs one when a repository created with an earlier version must change a
file **it owns** to keep working, or to get the improvement. For example:

- a new root script, a new line in `.gitignore`, a new row in the `AGENTS.md` command table;
- a new catalog entry or setting in `pnpm-workspace.yaml` that the packages rely on;
- a new required value in `platform/config/environments.ts`, or a renamed one;
- a workflow or buildspec step that calls a new bin.

It doesn't need one when the change lives entirely in the packages (repositories get it by the
version raise), or when it changes something only new repositories get and old ones can do
without; the preset writes that.

## The rules

1. **Idempotent.** Running a migration twice changes nothing the second time: a repository may
   run it again (a re-run after a failure, `migrations.json` left behind). Check before you
   change: the helpers below do.
2. **Patch owned files surgically.** Change the line, row, key or entry the release needs, and
   leave the rest of the file as the repository has it. Never rewrite a whole file the
   repository owns, and never regenerate it from the preset's template.
3. **Return a manual step instead of failing.** When the place to change is missing or holds a
   value you don't expect (someone edited the file), change nothing there and return a manual
   step that says exactly what to do. A migration throws only for a bug in itself.
4. **Never touch `domains/` code** (apps, infra, contracts), except through a codemod with tests
   for the shapes it handles and a manual step for the shapes it doesn't.
5. **Never deploy, never call AWS, never read secrets.** A migration only changes files; what has
   to be deployed is a manual step (see account setup below).
6. **Write it for every version it can meet**: a repository may skip releases, and then all the
   migrations in between run in order.

## Manual steps

Nx lets a migration return next steps: a `string[]`, or `{ nextSteps: string[] }`. Nx prints
them, and `launchway update` finds them in Nx's output by their marker, `Manual step:`, and
repeats them in its summary. So:

- make each step with `manualStep(text)` from `src/migrations/helpers.ts`: it adds the marker
  and keeps the step on one line (the update reads Nx's output line by line);
- return them all: `return manualSteps(ensureA(…), ensureB(…))` drops the `undefined` results.

Don't log steps with `logger.info`: only returned steps reach Nx's summary in both of its modes
(for a person, and for an AI agent).

## Helpers

`src/migrations/helpers.ts`. Each returns `undefined` when the file is as wanted (before or after
its change) or a manual step when it could not make the change safely, and each is idempotent.

| Helper | Does |
|---|---|
| `ensureFile(tree, path, content, { reference? })` | Creates a missing file; an existing one with other content is kept, with a step to merge Launchway's version |
| `ensureLine(tree, path, line, { after?, create? })` | Adds a line (`.gitignore`, `CODEOWNERS`) if no line equals it |
| `ensureTableRow(tree, path, heading, row, { after? })` | Adds a row to the first table under a markdown heading, unless a row with the same first cell is there; a missing file, heading or table, or another number of columns, is a step |
| `ensureJsonValue(tree, path, ["a", "b"], value, { replace? })` | Sets a value in a plain JSON file, creating objects on the way; another value already there is kept (a step) unless `replace` |
| `ensureCatalogEntry(tree, name, version, { comment?, replace? })` | Adds an entry to the catalog of `pnpm-workspace.yaml` in alphabetical place, keeping comments; another version is kept (a step) unless `replace` |
| `manualStep(text)`, `manualSteps(...results)` | Make a step; collect the steps to return |

Add a helper when two migrations would need the same patch, with tree tests for the change, a
second run that changes nothing, and each missing anchor.

## Adding a migration

1. Write it in `src/migrations/<version>/<name>.ts`, with a default export:

   ```ts
   import type { Tree } from "@nx/devkit";
   import { ensureLine, ensureTableRow, manualSteps } from "../helpers.ts";

   /** Lists `pnpm costs` in AGENTS.md and ignores its cache. */
   export default function addCostsCommand(tree: Tree): string[] {
     return manualSteps(
       ensureTableRow(tree, "AGENTS.md", "Commands", "| `pnpm costs` | The fixed costs per account |"),
       ensureLine(tree, ".gitignore", ".launchway/costs-cache"),
     );
   }
   ```

2. List it in `migrations.json` under `generators`, with the version that ships it (the
   migration runs for repositories updating from an older version to it or a newer one):

   ```json
   "add-costs-command": {
     "version": "0.3.0",
     "description": "Lists pnpm costs in AGENTS.md and ignores its cache.",
     "implementation": "./dist/migrations/0.3.0/add-costs-command"
   }
   ```

   `implementation` points at the compiled file in `dist/` (decision 0006): Nx loads it from
   `node_modules`, where Node doesn't strip types. `pnpm check:packages` fails when an entry
   points anywhere else or at a file missing from the tarball. The description is printed by
   `launchway update`: say what changes in the repository.
3. Raising another package's version in repositories (one that isn't `@launchway/*`) goes in
   `packageJsonUpdates` in the same file, the way Nx's own packages do it.
4. Test it on a tree (`src/migrations/<version>/<name>.test.ts`, `createTree()` from
   `@nx/devkit/testing`): the change on a repository as the preset wrote it, a second run that
   changes nothing, and a repository where the anchor was edited away (the manual step).
5. A new package in `packages/` goes into `nx-migrations.packageGroup` in `package.json`, or
   updates won't raise it; `pnpm check:packages` checks that the list matches `packages/`.

## Account setup changes

Some releases change what `pnpm account:deploy` creates in each account. A migration can't deploy
(hard rule 1); the version numbers tell the pipelines and the people instead:

- `LATEST_ACCOUNT_SETUP_VERSION` in `packages/config/src/index.ts` is the version of the account
  setup the release deploys, and `accountSetupVersions` says what each version added that the
  pipelines rely on. A release that changes the account setup raises it.
- Each environment in a repository's `platform/config/environments.ts` has `accountSetupVersion`:
  the version a person has deployed to that account. Pipelines stop before an environment whose
  version is too low for what they need (`firstNotDeployable`), with a message that says what to
  run.
- So a migration for such a release changes no account. It returns a manual step per
  environment: "Run `pnpm account:deploy <env>` from a laptop, then set `accountSetupVersion: <n>`
  for `<env>` in platform/config/environments.ts in a pull request." `launchway update` prints
  them, and the person does it.

## Testing an update end to end

```bash
node dev/try-update.ts [--keep]
```

`dev/try-update.ts` (repository-only, never published) builds and packs every package, starts a
throwaway Verdaccio on `127.0.0.1` with its storage in a temporary folder (no uplinks: it serves
only `@launchway/*`), publishes every package at `0.0.1-try.1` and then at `0.0.1-try.2` with a
fixture migration added to that copy of `@launchway/nx` (it writes `.launchway/try-update.txt`
and adds a row to `AGENTS.md` with the helpers, and returns a manual step). It creates a minimal
Nx workspace at `0.0.1-try.1`, then checks that `launchway update --dry-run` leaves the tree
clean, that `launchway update --to 0.0.1-try.2 --yes` raises every catalog entry and the lockfile,
applies the fixture and prints its manual step and summary, and that a second
`launchway update` says it is up to date. Then it stops Verdaccio and removes the temporary
folder (kept with `--keep` or after a failure). It needs the npm registry or a warm pnpm store,
and takes under a minute.

To try a real migration the same way, put it in place of the fixture (`FIXTURE_MIGRATION` and
its `migrations.json` entry in the script), and shape the workspace the script creates like the
files your migration changes.
