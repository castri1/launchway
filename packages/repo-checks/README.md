# @launchway/repo-checks

Part of Launchway, which deploys TypeScript and Python projects to AWS: the checks of a Launchway repository.

```bash
launchway-check boundaries               # the dependency rules, on the Nx graph
launchway-check contracts [--base <ref>] # breaking changes to OpenAPI documents and event schemas
launchway-check lockfiles                # dependencies only from the npm registry, PyPI and the workspace
launchway-check templates                # no IAM users, no duplicate API base paths, cdk-nag ran
launchway-run lint,typecheck,test [project]
```

The lockfiles check reads `pnpm-lock.yaml`, `uv.lock`, `pnpm-workspace.yaml` and the `.npmrc`
of the root and of every workspace project: every npm package must come from
https://registry.npmjs.org/ with an integrity hash, and no setting may point pnpm at another
registry; every Python package must come from https://pypi.org/simple, with sha256-hashed files
on https://files.pythonhosted.org/, or from a folder of the repository; and no workspace package
may take the name of a package installed from a registry (`@launchway/*`, `create-launchway`, a
catalog entry or a package in the lockfile). It reads `uv.lock` with Python's `tomllib`, through
`uv run --offline`, so it needs uv and the Python of `.python-version` (`uv python install`).

The contracts check uses oasdiff: `scripts/install-oasdiff.sh` installs a pinned, verified
binary into the repository's `.tools/bin/`. Run the commands in the repository.
