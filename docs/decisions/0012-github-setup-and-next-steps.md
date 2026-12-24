# 0012. New repositories get their next steps as a file, and a command that sets up GitHub

- Status: Accepted
- Date: 2026-12-24

## Context

At the end of a real run, `create-launchway` printed every next step in the terminal: about 60
lines with a `gh repo create` command, an explanation of GitHub's immutable OIDC subject with
two `gh api` commands, the branch ruleset as a JSON here document, then the account setup and
the generators. It was hard to read, scrolled away, and was lost once the terminal closed. The
GitHub part was also the most error-prone: the IDs must be committed before `main` is
protected, and the ruleset is refused on private repositories of GitHub Free with a bare
HTTP 403.

The options considered:

- **Keep printing everything**, shortened. The steps can't be shortened much without losing
  the commands, and the terminal still isn't where people come back to them.
- **A file only.** Readable and kept, but the GitHub steps stay a list of commands to copy, in
  the right order, by hand.
- **A short ending, the details in a file, and a command for the GitHub steps.** Chosen.

For the command, where it lives matters: every new npm package needs its trusted publisher
configured by hand on npm before its first publish (decision 0009), so it goes into an existing
package. `@launchway/config` is a dependency-free library that every CDK app imports; a command
with prompts doesn't belong there. `@launchway/release` is about pipelines and calls AWS. The
`launchway` command of `@launchway/nx` is already the repository's own command (`new`, `update`),
and the same package's preset writes the file that documents it.

## Decision

- `create-launchway` ends with five numbered steps within 80 columns, the first commit's
  commands before them when git couldn't make it, and points to `NEXT-STEPS.md` (`--verbose`
  also prints that file).
- The preset writes **`NEXT-STEPS.md`** at the root of every new repository, from the answers,
  and the first commit includes it. It holds every step with the repository's own names,
  accounts and emails, including the GitHub commands for doing that part by hand. It is meant to
  be deleted once the steps are done; the README's "First steps", `AGENTS.md` and
  `docs/launchway/` keep what it explains.
- **`pnpm github:setup`** (`launchway github setup`, in `@launchway/nx`) creates the GitHub
  repository and pushes, writes and commits `devops.github.ids` when the repository uses the
  immutable subject, and creates the `main` ruleset. Each step is explained and confirmed, is
  skipped when already done, and has `--dry-run` (read-only `gh` and `git` calls) and `--yes`.
  It never calls AWS, never force-pushes and never deletes; `--yes` never changes a ruleset that
  is already there, and reports one that differs as left to do.
- Repositories created before this change get neither, through no migration: they are already
  on GitHub, and both are only for getting there.

## Consequences

- The terminal shows what to do next at a glance, and the details stay in the repository, under
  review like any file, and are deleted when done.
- `@launchway/nx` now depends on `@clack/prompts`, as `create-launchway` does, for the yes or no
  questions.
- `NEXT-STEPS.md` repeats what `docs/launchway/accounts.md` says about the account setup, for
  this repository's accounts. Its tests in `@launchway/nx` and the preset's snapshot show every
  change to it, and the steps must change in both places together.
- The command changes a GitHub repository, so agents ask the person before running it at all:
  the new repository's `AGENTS.md` says so, and its `.claude/settings.json` asks before any
  command line with `github` and `setup` in it, `gh repo create`, and `gh api` with a method.
  That asks for `--dry-run` too: narrower patterns (only `--yes`, `-y`) were easy to get around
  with quoting, tabs or another way to start the bin, and one more question is cheap.

## Well-Architected pillar favoured

Operational excellence (the first steps are repeatable and checked, not copied by hand) and
security (`main` gets protected the same way every time, and the IDs are trusted before it is),
over nothing: the command is free and optional.
