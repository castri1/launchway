# Releasing Launchway

Launchway is twelve npm packages: the eleven `@launchway/*` packages and `create-launchway`, all
in `packages/`, all at one version (decision 0007). They are published only by
`.github/workflows/publish.yml`, from GitHub Actions, with npm **trusted publishing** (GitHub's
OIDC token, so no npm token exists anywhere) and **provenance** (each version links to the commit
and the workflow run that built it). The owner approves every publish. The decision is in
[`docs/decisions/0009-publishing.md`](../../docs/decisions/0009-publishing.md).

Nobody publishes from a laptop. An agent pushes a release tag or approves a publish run only
with `pnpm packages:release … --confirm v<version>`, after the owner's explicit yes to that
version (AGENTS.md, hard rule 1). `dev/release/publish.ts` refuses
npmjs unless it runs in `publish.yml` for a `v*` tag, with provenance.

## Releasing a version

`pnpm packages:release` runs each step below for you. `setup` is for the owner, in a terminal.
`tag` and `approve` ask before acting; `--confirm v<version>` (the exact tag) answers yes instead,
which is how an agent runs them, remotely, after the owner's yes to that version in the
conversation. Every check runs either way. The owner can also approve the run on GitHub, from the
app or the website:

```bash
pnpm packages:release setup            # once: every package exists and trusts publish.yml
pnpm packages:release prepare 0.1.0    # the version pull request; merge it when CI passes
git switch main && git pull
pnpm packages:release tag              # checks main and CI, then pushes v0.1.0
pnpm packages:release approve          # once verify and scan pass: approve, watch, check npm
pnpm packages:release status           # any time: each package's version on npm, and provenance
```

The steps it runs:

1. **Version pull request.** On a branch from main:

   ```bash
   pnpm packages:version 0.1.0
   ```

   It sets every `packages/*/package.json` and `packages/nx/generators.json` to the version
   (Nx Release, the fixed group in `nx.json`; no commit, tag or changelog). It refuses a version
   that is not exact semver (`1.2.3`, `1.2.3-rc.1`), not above 0.0.0, or not above the current
   one. A prerelease is published under the `next` dist-tag, a release under `latest`. Commit,
   open the pull request, let CI pass, merge it.

2. **Tag the merge commit** on main and push the tag:

   ```bash
   git switch main && git pull
   git tag -a v0.1.0 -m "Launchway 0.1.0"
   git push origin v0.1.0
   ```

3. **verify** runs (about as long as `checks` plus `e2e`): the repository is public,
   the tag is on main and is `v` + every package's version, then `pnpm check`, `pnpm e2e`, and
   it packs the tarballs (their SHA-256 are in the run's summary). Then **scan** checks those
   exact tarballs again (only UTF-8 files; no unknown account ID or real email address).

4. **Approve.** The publish job waits for the `npm` environment: open the run, **Review
   deployments**, tick `npm`, **Approve and deploy**. It publishes the tarballs verify made,
   dependencies first: `common`, `config`, `cdk-patterns`, `flags`, `knowledge`,
   `platform-shared`, `accounts`, `pipelines`, `release`, `repo-checks`, then `@launchway/nx` and
   `create-launchway` last, because those two install the others by version.

5. **Check** on npmjs.com that each package shows the version with a provenance badge, or in any
   folder: `npm view create-launchway@0.1.0 dist.attestations`.

If the publish job fails half-way, fix the cause (usually a trusted publisher's settings on
npmjs.com) and use **Re-run failed jobs**: versions already published are skipped, once
`publish.ts` has checked that each is the same tarball (npm's `dist.integrity`, its sha512). If
one differs, the run publishes nothing and fails. A published version can never be changed or
published again: a fix in the code needs a new version. The re-run reads the repository's
visibility again, so a run that failed because the repository was private passes once it is
public.

## One-time setup (the owner)

Do these in order. Steps 5 and 6 must happen within two days, because npm expires a trusted
publisher that has not published within 48 hours of being created.

1. **Make `castri1/launchway` public.** npm records provenance only for packages published from
   a public repository, and `publish.yml` refuses to publish without it.
2. **Create the environment `npm`** (repository Settings → Environments → New environment,
   name `npm`):
   - Required reviewers: `castri1`. Leave **Prevent self-review** off, since the same person
     pushes the tag and approves.
   - Deployment branches and tags: **Selected branches and tags**, add a tag rule `v*`.
   - No secrets and no variables.
3. **Protect the release tags** (recommended): Settings → Rules → Rulesets → New tag ruleset,
   target `v*`, restrict creations, updates and deletions, with `castri1` (or Repository admin)
   as the only bypass. A pushed release tag then never moves.
4. **Make sure every package exists on npm.** npm adds a trusted publisher only to a package
   that exists. `create-launchway` exists (as the staged placeholder `0.0.0-stage`); the eleven
   `@launchway/*` packages don't yet. Create each the way `create-launchway` was created: logged
   in as `castri1` (with 2FA, npm 11.15 or later), in an empty folder with only a
   `package.json` such as `{ "name": "@launchway/common", "version": "0.0.0-placeholder.0",
   "license": "MIT" }`, run `npm stage publish --access public --tag placeholder` (npm needs a
   dist-tag for a prerelease version). npm creates the package with
   the public placeholder `0.0.0-stage`; the staged version itself stays private until someone
   approves it. Never approve it; reject it (`npm stage reject <id>` or on npmjs.com) after the
   first real release, once you have seen that the package keeps existing. Check each with
   `npm view <package> versions`, or `pnpm packages:release status`. The packages: `accounts`, `cdk-patterns`, `common`, `config`,
   `flags`, `knowledge`, `nx`, `pipelines`, `platform-shared`, `release`, `repo-checks`. The
   scope `@launchway` belongs to the npm organization `launchway`.
5. **Add a trusted publisher to each of the twelve packages** (npmjs.com → the package →
   Settings → Trusted publishing → GitHub Actions):

   | Field | Value |
   |---|---|
   | Organization or user | `castri1` |
   | Repository | `launchway` |
   | Workflow filename | `publish.yml` |
   | Environment name | `npm` |
   | Allowed actions | also allow publishing directly with `npm publish` |

   New configurations only allow staged publishing unless direct publishing is ticked, and the
   workflow publishes directly. `pnpm packages:release setup` does this for every package that
   lacks it, and checks the result. By hand, for each package (npm 11.15 or later, 2FA):

   ```bash
   npm trust github <package> --file publish.yml --repo castri1/launchway --env npm --allow-publish
   ```

6. **Release the first version** (above), within two days of step 5.
7. **After the first publish**, on each package: Settings → Publishing access → **Require
   two-factor authentication and disallow tokens**. Trusted publishing keeps working; no token
   can publish.

If the repository moves (renamed, or to an organization), every trusted publisher must be added
again for the new name, and `repository` in the root `package.json` changed, since
`pnpm check:packages` checks each package's `repository`, `homepage` and `bugs` against it.

## How it works

| File | What it does |
|---|---|
| `version.ts`, `versions.ts` | `pnpm packages:version`; the version rules (semver, above 0.0.0, lockstep) |
| `pack.ts` | Builds and packs every package with `pnpm pack` into a folder (as `pnpm check:packages` does) and scans the tarballs with the general rules; never reads `LAUNCHWAY_PRIVATE_VALUES` |
| `scan.ts` | `--tarballs <dir>`: scans the tarballs with the general rules, plus `LAUNCHWAY_PRIVATE_VALUES` when it is set (`../private-values.ts`, `../tarball.ts`; Node.js built-ins only), in publish.yml's `scan` job |
| `release.ts` | `pnpm packages:release`: the steps above (`setup`, `prepare`, `tag`, `approve`, `status`), with npm, git and gh |
| `publish.ts` | `check-tag <tag>`; `publish --tarballs <dir> --registry <url> [--provenance]`: `pnpm publish <tarball>` for each, dependencies first, skipping versions already published as the same tarball and refusing any published as another |
| `.github/workflows/publish.yml` | The three jobs above |

The publish job installs nothing and restores no cache: `publish.ts` imports only Node's own
modules, so no dependency's code runs in the job that can get a publish token. It publishes the
tarballs the verify job packed and tested; the artifact download fails if they changed.

Only pnpm packs (decision 0006): `pnpm pack` applies `publishConfig` and turns `catalog:` and
`workspace:*` into the version. `pnpm publish <tarball>` publishes the tarball's `package.json`
as packed.

## Trying it

`pnpm e2e` publishes through the same `publish.ts` to a local Verdaccio (dev/e2e/README.md), so
every e2e run tests the order and the tarballs; `pnpm e2e --only install` is the quick one. The
tests are `node --test dev/release/*.test.ts` (part of `pnpm check:packages`).

## Private values of a deployment

No list of a deployment's values is kept in this repository or its settings. The packages are
built only from this public repository, so such a value could reach them only after being
committed here, and `checks.yml` rejects unknown account IDs and real email addresses on every
change. A maintainer can still scan for an exact list locally:
`LAUNCHWAY_PRIVATE_VALUES=$'<value>\n<value>' pnpm check:packages --require-private-values`.
