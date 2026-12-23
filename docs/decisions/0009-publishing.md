# 0009. Launchway is published from GitHub Actions with npm trusted publishing and provenance

- Status: Proposed
- Date: 2026-12-22

## Context

Launchway's twelve packages share one version (decision 0007) and are packed only by pnpm
(decision 0006). Decision 0007 left the publish workflow open: who may publish, from which
commit, with which credentials. Facts that shape it:

- npm **trusted publishing** lets a GitHub Actions job publish with its OIDC token, exchanged
  for a short-lived token for one package; no npm token is stored anywhere. It needs a
  GitHub-hosted runner, `id-token: write`, and a trusted publisher on each package naming the
  repository, the workflow file and, optionally, a GitHub environment. npm adds a trusted
  publisher only to a package that already exists, and expires one that has not published within
  48 hours. Configurations made since September 2026 allow only staged publishing unless direct
  publishing is ticked. (docs.npmjs.com/trusted-publishers, docs.npmjs.com/cli/v12/commands/npm-trust,
  GitHub changelog 2026-09-03 and 2026-10-02.)
- **Provenance** is recorded only for packages published from a **public** repository; trusted
  publishing works from a private one, without provenance. npm also requires `repository.url` in
  package.json to match the repository. (docs.npmjs.com/trusted-publishers,
  docs.npmjs.com/generating-provenance-statements.)
- **pnpm 12.30.1**, this repository's, publishes with trusted publishing and provenance on its
  own: OIDC is tried first in CI, and provenance is attached under trusted publishing for a
  public repository (pnpm.io/cli/publish; pnpm's own release workflow stages pnpm this way). So
  the npm CLI is not needed, and pnpm's packing (`publishConfig`, `catalog:`) is kept.
- The workflow requires Launchway's repository to be public (it will be, before the first
  publish). Its owner is the only person who may publish.

Options considered:

1. Publish from the owner's laptop with `pnpm publish`. Simple, but nothing proves which commit
   a version came from, and it needs a long-lived login on a laptop.
2. Publish from CI with an npm token in a GitHub secret. The token can leak and must be rotated.
3. Publish from CI with trusted publishing and provenance, gated by a GitHub environment the
   owner approves.
4. As 3, but stage the versions (`pnpm stage publish`) and approve them on npmjs.com with 2FA.
   npm recommends it; it means twelve approvals on npmjs.com (one batch at best) on top of, or
   instead of, the GitHub approval.

## Decision

Option 3.

- **The version is a pull request.** `pnpm packages:version <version>` (`dev/release/version.ts`)
  runs Nx Release's version step for the fixed group and writes the version into
  `packages/nx/generators.json`; it refuses non-semver, 0.0.0 and below, and anything not above
  the current version.
- **A tag starts the publish.** Pushing `v<version>` starts `.github/workflows/publish.yml`; no
  `workflow_dispatch`, so there is one way in, the OIDC token always names a tag, and a failed run
  is resumed with "Re-run failed jobs".
- **verify** (read-only) checks the repository is public (asking GitHub at run time, so a re-run
  after making it public passes), the tag is on main and matches every package's version, runs
  `pnpm check` and `pnpm e2e`, packs the tarballs (`dev/release/pack.ts`) and uploads them as an
  artifact.
- **publish** runs in the GitHub environment `npm`, whose required reviewer (the owner) approves
  every run, with `contents: read` and `id-token: write` only. It installs nothing and restores
  no cache; it downloads the verified tarballs (the download checks their digest) and runs
  `dev/release/publish.ts`, which imports only Node's own modules and publishes each tarball with
  `pnpm publish <tarball> --provenance`, dependencies first (`@launchway/nx` and
  `create-launchway` last, since they install the others by version), skipping versions already
  published as the same tarball (the registry's `dist.integrity` is the tarball's sha512); if one
  was published from another tarball, it publishes nothing and fails. `latest` for a release,
  `next` for a prerelease.
- **Provenance is required.** If the repository is not public, verify fails with a message, rather
  than publish versions that can never be traced to their source; `publish.ts` refuses npmjs
  without `--provenance`, and anywhere but in this workflow for a `v*` tag.
- **Every package names its source**: `repository` (with `directory`), `homepage`, `bugs`, and
  `publishConfig.access: public`. `pnpm check:packages` checks them against `repository` in the
  root `package.json`, Launchway's own repository (not the deployment's `devops.github`), and
  allows the GitHub owner's name only there.
- `pnpm e2e` publishes through the same `publish.ts`, to its local Verdaccio, so the order and the
  tarballs are tested on every e2e run.

## Consequences

- Easier: no npm token exists; each version links to its commit and workflow run; a release is a
  reviewed pull request, a tag and one approval; what is published is exactly what was tested.
- Harder: the owner sets up, once, the environment, a trusted publisher on each of the twelve
  packages (each must exist first) and, after the first publish, "disallow tokens" on each
  (`dev/release/README.md`). A new package needs the same before the release that adds it.
  Moving or renaming the repository means new trusted publishers.
- An agent may push the tag and approve the run (`pnpm packages:release tag|approve --confirm
  v<version>`) after the owner's explicit yes to that version in the conversation, so a release
  can be done remotely. The approval is then made with the owner's GitHub login, so the owner's
  yes in the conversation is the go; it must name the version.
- The repository must be public before the first publish. GitHub environments with required
  reviewers are free for public repositories.
- Changing to staged publishing later (option 4) is a change to one command and to each trusted
  publisher's allowed actions.

## Well-Architected pillar favoured

Security: no stored credential, a human approval and a verifiable link from every version to
its source. It trades a little operational excellence: a one-time setup per package on npmjs.com.
