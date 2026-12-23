# 0010. New repositories are written from templates kept in @launchway/nx

- Status: Accepted
- Date: 2026-12-22

> **Update.** `docs/design.md` has since been rewritten for any Launchway repository, so it is
> bundled unchanged and the edits to it are gone too. Launchway's development history moved out
> of it, into a document that isn't bundled.
>
> **Update (0.2.0).** New repositories also get Launchway's Python libraries, `libs/py/common`
> (`launchway-common`) and `libs/py/flags` (`launchway-flags`), which are not on PyPI: without
> them, Python code could not read feature flags as the documents describe. Their templates are
> copies of this repository's `libs/py/`, kept equal file for file and byte for byte by
> `templates.test.ts`, like the shared tooling; the templates' `pyproject.toml` lists them as uv
> workspace members.

## Context

Decision 0008 built new repositories from the files of the repository Launchway was developed
in, which was also a working deployment: the preset copied them, or edited them through lists of
edits with reasons, and stored the result in the package at build time. Launchway's own
repository holds only Launchway: no `platform/`, no deployment config. The preset can no longer
read those files, and nothing of a deployment may reach the packages.

Options considered:

1. Keep reading a deployment's files at build time. Ties the package to that deployment, and
   Launchway's own repository could not build it.
2. Keep the files in `@launchway/nx`, in their final form, and keep this repository's tooling
   equal to them by a test.

## Decision

Option 2.

- **One source: `packages/nx/src/preset/files/`.** Every file a new repository gets whatever the
  answers is there, as it will be written, named `<path>.template` (so this repository's tools
  don't read `files/package.json`, `files/biome.json` or `files/.gitignore` as their own, and npm
  keeps the dotfiles). The tree was written once from 0008's output; the lists of edits are gone.
  To change what new repositories get, change the template.
- **Tokens only for the answers.** The preset fills in `{{name}}` (package.json), `{{owners}}`
  (CODEOWNERS), `{{date}}` (record 0001) and `{{version}}` (the `@launchway/*` catalog
  entries). `README.md` and `platform/config/environments.ts` stay rendered in code from the
  answers.
- **Launchway's docs are still bundled from `docs/`.** `docs/design.md` and the decision records
  from 0002 are read at build time, without edits, into `docs/launchway/`.
  Nothing else outside `packages/nx` is read, at build time or from source.
- **Drift rule.** The tooling this repository shares with new repositories (`.editorconfig`,
  `.gitleaks.toml`, `.node-version`, `.python-version`, `biome.json`, `tsconfig.base.json`,
  `lefthook.yml`, `CLAUDE.md`, `platform/pipelines/scripts/install-toolchain.sh`) stays byte for
  byte equal to its template, and the template catalog's third-party versions, `packageManager`,
  `engines` and Python tools equal this repository's (without development-only tools such as
  Verdaccio). `templates.test.ts` checks it, refuses Launchway-only text in the templates, and
  compares the preset's output for fixed answers with a committed snapshot
  (`packages/nx/fixtures/preset-output.txt`), so every change to what new repositories get
  shows in a diff.

## Consequences

- Easier: `@launchway/nx` builds from its own folder and `docs/`, so it can move to the public
  repository; a template change is a plain diff of the file and of the snapshot.
- Harder: a change to the shared tooling, or a version in the catalog, must be made in both
  places in the same pull request (the test says which file). Other files, such as AGENTS.md
  and the workflows, can now differ between this repository and new ones without a test
  noticing: review template changes with that in mind.
- New repositories' `nx.json` no longer carries the `release` settings, which only Launchway's
  repository uses to version its packages.
- Launchway's `docs/design.md` describes any Launchway repository, so it is bundled without
  edits.

## Well-Architected pillar favoured

Operational excellence: what a new repository gets is in one place, reviewed as plain files.
Traded away: some automatic sameness between this repository and new ones, kept only for the
shared tooling.
