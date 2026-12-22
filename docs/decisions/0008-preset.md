# 0008. New repositories are written from this repository's files, with listed edits

- Status: Accepted; superseded in part by [0010](0010-templates-in-launchway-nx.md)
- Date: 2026-12-21

> **Superseded in part by [0010](0010-templates-in-launchway-nx.md).** The preset no longer
> reads this repository's files: what new repositories get is kept in
> `packages/nx/src/preset/files/`, and the lists of edits are gone. Only Launchway's design and
> decision records are still bundled from `docs/` at build time; since 0010's update, the design
> is bundled unchanged, without the edits below.

## Context

`npx create-launchway` must create a repository that passes its own `pnpm check` from the first
commit (design.md section 10). It collects the answers, then runs the `@launchway/nx:preset`
generator, which writes the repository. A new repository is this one without the orders example,
without Launchway's own sources (`packages/`, `dev/`) and without its history, with its own
values. The preset runs from `node_modules`, where this repository isn't.

Options considered:

1. Hand-written templates in the package. Simple, but every file exists twice and drifts.
2. Copy this repository's files at build time and edit them with ad hoc code. One source, but
   nothing says what differs, or why, and a change here can leak into new repositories unseen.
3. Copy this repository's files, unchanged or through a list of edits, each with its reason; fail
   when an edit no longer fits; store the result in the package at build time.

## Decision

Option 3.

- **One source.** `packages/nx/src/preset/reference.ts` reads this repository's files: some are
  copied unchanged (`IDENTICAL_FILES`), others go through a list of edits (`find`, `replace`,
  `why`): AGENTS.md, the well-architected skill, the workflows, `.gitignore`, CODEOWNERS, the
  decision README and record 0001, `docs/design.md` (into `docs/launchway/`). A required edit
  whose text is gone fails, naming the file, so a change to one of these files here must say
  what new repositories get. Forbidden leftovers (`packages/`, `dev/`, `check:packages`,
  `docs/design.md`) fail too.
- **Answers render the rest**: `package.json` (Launchway's commands through their bins),
  `pnpm-workspace.yaml` (this catalog, `@launchway/*` pinned to the preset's version),
  `pyproject.toml`, `README.md`, CODEOWNERS owners, and `platform/config/environments.ts` from
  `configFromAnswers()`, in the same style and with the same comments as this repository's.
- **Built into the package.** `dev/preset-reference.ts` stores the adapted files in
  `dist/preset/reference.json` (one JSON file: npm drops dotfiles such as `.gitignore` from a
  tarball). The build's Nx inputs list every file it reads; `check:packages` checks the file is
  there and has none of this repository's private values.
- **Tests compare with this repository**: unchanged files are equal; adapted ones differ only
  where an edit says; the rendered `environments.ts` evaluates to exactly `configFromAnswers()`
  and keeps this repository's comments. `node dev/try-preset.ts` creates repositories from the
  packed tarballs and runs `pnpm check` in them.
- **New repositories start clean.** The preset refuses a folder that already holds any file it
  would write; `pnpm launchway update` changes existing repositories. The example is added only
  with `example: true`, through the generators.
- **Launchway's documentation is copied, not linked**: `docs/launchway/` (design, account and
  pipeline docs, decisions from 0002) is read-only in a new repository, refreshed by updates;
  its own decisions start at `docs/decisions/0001`.

## Consequences

- Easier: what a new repository gets is visible in one file with reasons, and checked on every
  pull request; changing AGENTS.md or a workflow here can't silently break new repositories.
- Harder: changing a file the preset adapts may need its edits updated in the same pull request.
- The preset starts a git repository when the folder isn't one (lefthook's `prepare` needs it),
  and installs oasdiff, which nothing else installs in a new repository.
- The uv workspace root of a new repository stays virtual (no `[project]`), so `uv sync`
  installs every member; until the first Python project, uv warns that it has no
  `requires-python`.
- Next: `create-launchway` runs the preset; `pnpm launchway update` refreshes `docs/launchway/`
  and the copied files through migrations.

## Well-Architected pillar favoured

Operational excellence: new repositories are built from the code that is tested here, and every
difference is written down. Nothing is traded away; the cost is keeping the edits current.
