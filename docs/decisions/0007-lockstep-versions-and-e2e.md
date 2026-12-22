# 0007. Launchway's packages share one version and are tested end to end against a local registry

- Status: Accepted
- Date: 2026-12-21

## Context

Launchway publishes eleven packages, soon twelve with `create-launchway` (decisions 0005 and
0006). A generated repository pins them in its catalog, and `launchway update` moves them to a
new version through Nx migrations. Design.md section 10 says a version is published only if CI
has created a repository, run every generator, the checks and the CloudFormation build.
`npx create-launchway` and `launchway update` install packages by name and version, so that test
needs a registry; `pnpm check:packages` installs tarballs, which tests neither command.

Options considered for versions:

1. Independent versions per package. Each repository would have to know which combinations work
   together, and migrations would be spread across packages.
2. One version for every package (lockstep). One number to pin, update to and support.

Options considered for the registry: publishing test versions to npmjs under a tag (public, and
irreversible), a hosted private registry (an account and a cost), or a local Verdaccio that
lives only for the test run.

## Decision

- **Lockstep versions with Nx Release.** `nx.json` has a `release` block: one fixed group of
  every project under `packages/` (a new package joins by being there), versions given explicitly
  (`nx release version <version>`, the current one read from disk, no conventional commits), no
  changelog for now (the commit messages are not conventional commits, so a generated changelog
  would be empty), and no git commit, tag or push: the publish workflow, still to be decided,
  does those. Inter-package dependencies stay `catalog:`; `pnpm publish` writes the exact version.
- **`pnpm e2e` tests the packages through a registry** (`dev/e2e/`, never published): a local
  Verdaccio (a pinned devDependency), every package published from a worktree of HEAD at
  `0.0.1-e2e.<run>.<n>`, then scenarios that install the packages, create repositories with
  `create-launchway`, run every generator, `pnpm check` and `launchway update`. A scenario whose
  feature is not built yet is reported as skipped, never as passed. Only that run can publish to
  the registry, and nothing reaches AWS (fake AWS config, no credentials, an AWS endpoint that
  leads nowhere).
- **CI runs it** (`.github/workflows/launchway.yml`) on changes to `packages/`, `dev/` and the
  workspace files, with `contents: read` only. It is not part of `pnpm check`: it takes minutes
  and needs the network.

## Consequences

- Easier: a repository pins one version; a release is tested the way users install it; the
  harness fills in as `create-launchway`, the preset and `launchway update` land.
- Harder: every package gets a new version even when it did not change. The e2e run is slow, so
  it runs only when Launchway's code changes.
- The e2e versions are prereleases of 0.0.1, not 0.0.0: `nx migrate` reads a version that is
  not above 0.0.0 as 0.0.0 and would not see an update between two of them. Real versions must
  be above 0.0.0 for the same reason.
- Next: the publish workflow (npm provenance, who may trigger it, the tag and the commit), which
  waits for the owner's decision.

## Well-Architected pillar favoured

Operational excellence and reliability: what users install is tested end to end before it is
published. The cost is CI time on changes to Launchway.
