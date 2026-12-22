# 0006. Launchway's packages are published as compiled JavaScript, packed by pnpm

- Status: Accepted
- Date: 2026-12-21

## Context

In this repository Node.js runs the packages' TypeScript source directly (decision 0005). Node
refuses to strip types from files under `node_modules` (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`),
so a published package must ship JavaScript and type declarations. This repository must keep
running from source, without a build step before every command.

Options considered:

1. Ship TypeScript only and ask users to run a loader. Every repository and pipeline would need
   it, and it breaks under `node_modules` anyway.
2. Point `exports` at `dist/` everywhere. This repository would then need a build before tests,
   synth and every command, and a stale `dist/` would hide changes.
3. Keep `exports` and `bin` on `src/*.ts` for this repository, and give the published package
   `dist/` through `publishConfig`, which `pnpm pack` applies.

## Decision

Option 3.

- **Each package has `tsconfig.build.json`** (declarations, declaration maps, source maps) and
  an Nx `build` target: `tsc -p tsconfig.build.json`, then `dev/copy-assets.ts` copies the
  non-TypeScript files in `src/` (generator templates, schema.json) beside the compiled code. The
  output is `dist/`, cached and ignored by git. `src/` ships too (without tests), because the
  declaration maps point at it and agents read the patterns' secure defaults there.
- **`publishConfig.exports` and `publishConfig.bin` point at `dist/`.** Packages are packed and
  published only with pnpm (`pnpm pack`, `pnpm publish`): npm ignores `publishConfig` and would
  publish the TypeScript entry points.
- **Every runtime import is declared by the package that makes it.** `aws-cdk-lib` and
  `constructs` are peer dependencies of `cdk-patterns`, `accounts` and `pipelines` (a second copy
  breaks `instanceof`), and `@nx/devkit` of `nx`, `knowledge` and `repo-checks`.
- **Launchway packages depend on each other with `catalog:`**, and so does every project here.
  This repository's catalog says `workspace:*`; a repository created with Launchway has the
  published version there. `pnpm pack` writes the exact version into the tarball. The generators
  always write `catalog:`.
- **Commands are bins**, each starting with `#!/usr/bin/env node` and answering `--help` without a
  repository or AWS: `launchway`, `launchway-account`, `launchway-check`, `launchway-run`,
  `launchway-knowledge`, `launchway-mcp`, `launchway-pipeline` and `launchway-release`, and
  `create-launchway` (the unscoped package that creates a repository). A bin runs
  the command's file as its own process, so that file stays the main module.
- **`pnpm check:packages` proves it in `pnpm check`**: it packs every package, installs the
  tarballs into a new project outside the repository (no hoisting), imports every module, runs
  every bin, type-checks a consumer, runs a generator, and fails if a tarball contains tests,
  fixtures or one of this repository's private values. Its code is in `dev/`, which holds tooling
  for developing Launchway and is never published.
- Every package and the repository are MIT-licensed.

## Consequences

- Easier: what users install is checked on every pull request, including that it carries none of
  this repository's account IDs or names.
- Harder: `pnpm check` packs and installs twelve packages (a few seconds with pnpm's store warm;
  the first run needs the registry). A file the code reads at runtime must be in `src/` (copied
  into `dist/`) or listed in `files`.
- The root scripts, the workflows, the pipelines' Build step and `.mcp.json` run the bins, as in a
  repository created with Launchway: the root lists every `@launchway/*` package in its
  devDependencies (`catalog:`, so `workspace:*` here) so their bins are linked at the root. Here
  pnpm's bin shims point straight at `packages/*/src/bin/*.ts`, outside `node_modules`, so Node
  strips their types. `.mcp.json` runs `node node_modules/@launchway/knowledge/src/bin/launchway-mcp.ts`
  instead of `pnpm exec launchway-mcp`, because pnpm can write to stdout, which is the MCP
  channel. Versioning the packages in lockstep and publishing come next.

## Well-Architected pillar favoured

Operational excellence: the published packages are built and checked by the same pipeline as the
code, so a broken release shows up in a pull request. Nothing is traded away; the cost is a slower
`pnpm check`.
