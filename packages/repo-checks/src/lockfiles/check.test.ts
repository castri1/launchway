import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkLockfiles, LOCAL_TARBALLS_ENV } from "./check.ts";
import { checkPackageNames, isLaunchwayRepository, parseWorkspace } from "./names.ts";
import { parseWorkspaceYaml } from "./registries.ts";

const workspaceOf = (text: string) => parseWorkspace(parseWorkspaceYaml(text).data);

/** This repository's Python, which uv has installed wherever these tests run. */
const PYTHON_VERSION = readFileSync(
  path.resolve(import.meta.dirname, "../../../../.python-version"),
  "utf8",
);

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function repository(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), "repo-checks-lockfiles-"));
  dirs.push(root);
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  return root;
}

const manifest = (name: string) => `${JSON.stringify({ name, private: true })}\n`;

const WORKSPACE = `packages:
  - domains/*/libs/*
  - platform/*
  - "!platform/ignored"
catalog:
  "@launchway/nx": 1.2.3
  left-pad: 1.3.0
catalogs:
  legacy:
    is-odd: 3.0.1
`;

const LOCK = `lockfileVersion: '9.0'

importers:

  .:
    devDependencies:
      '@platform/config':
        specifier: workspace:*
        version: link:platform/config

  platform/config: {}

packages:

  '@launchway/nx@1.2.3':
    resolution: {integrity: sha512-nx==}

  is-even@1.0.0:
    resolution: {integrity: sha512-even==}
`;

const UV_LOCK = `version = 1

[[package]]
name = "pydantic"
version = "2.13.0"
source = { registry = "https://pypi.org/simple" }
wheels = [
    { url = "https://files.pythonhosted.org/packages/ab/cd/pydantic-2.13.0-py3-none-any.whl", hash = "sha256:${"0".repeat(64)}" },
]
`;

const RENAME =
  'Rename the workspace package (its package.json "name" and every dependency on it), for example to "@<domain>/<name>".';

describe("checkLockfiles", () => {
  it("passes a repository whose dependencies come from the registries and its workspace", async () => {
    const root = repository({
      "package.json": manifest("acme"),
      "pnpm-workspace.yaml": WORKSPACE,
      "pnpm-lock.yaml": LOCK,
      "uv.lock": UV_LOCK,
      ".python-version": PYTHON_VERSION,
      "pyproject.toml": "[tool.uv.workspace]\nmembers = []\n",
      "platform/config/package.json": manifest("@platform/config"),
      "domains/orders/libs/contracts/package.json": manifest("@orders/contracts"),
    });
    expect(await checkLockfiles(root, {})).toEqual({
      checked: ["pnpm-lock.yaml (2 packages)", "uv.lock (1 packages)"],
      workspacePackages: 2,
      problems: [],
    });
  });

  it("reports missing lockfiles, and needs uv.lock only next to a pyproject.toml", async () => {
    const withPython = repository({
      "package.json": manifest("acme"),
      "pnpm-workspace.yaml": WORKSPACE,
      "pyproject.toml": "",
    });
    expect((await checkLockfiles(withPython, {})).problems).toEqual([
      "pnpm-lock.yaml is missing: run `pnpm install` and commit pnpm-lock.yaml, so every install gets the same, checked versions.",
      "uv.lock is missing next to pyproject.toml: run `uv lock` and commit uv.lock, so every install gets the same, checked versions.",
    ]);
    const withoutPython = repository({
      "package.json": manifest("acme"),
      "pnpm-workspace.yaml": WORKSPACE,
      "pnpm-lock.yaml": LOCK,
    });
    expect(await checkLockfiles(withoutPython, {})).toMatchObject({
      checked: ["pnpm-lock.yaml (2 packages)"],
      problems: [],
    });
  });

  it("reports a lockfile it can't read", async () => {
    const root = repository({
      "package.json": manifest("acme"),
      "pnpm-workspace.yaml": WORKSPACE,
      "pnpm-lock.yaml": "packages:\n  a: [\n",
    });
    const { problems } = await checkLockfiles(root, {});
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(
      /^pnpm-lock\.yaml: not valid YAML: .*\. Run `pnpm install` to write it again\.$/s,
    );
  });

  it("reports sources and names together, with the files they are in", async () => {
    const root = repository({
      "package.json": manifest("acme"),
      "pnpm-workspace.yaml": WORKSPACE,
      "pnpm-lock.yaml": `${LOCK}
  left-pad@https://example.net/left-pad.tgz:
    resolution: {integrity: sha512-l==, tarball: https://example.net/left-pad.tgz}
`,
      "platform/config/package.json": manifest("@platform/config"),
      "platform/nx/package.json": manifest("@launchway/nx"),
      "platform/ignored/package.json": manifest("create-launchway"),
      "domains/orders/libs/even/package.json": manifest("is-even"),
      "domains/orders/libs/odd/package.json": manifest("is-odd"),
    });
    expect((await checkLockfiles(root, {})).problems).toEqual([
      "pnpm-lock.yaml: left-pad@https://example.net/left-pad.tgz is downloaded from that URL. npm packages must come from the npm registry (https://registry.npmjs.org/) with an integrity hash: depend on the registry's version instead.",
      `domains/orders/libs/even/package.json: the workspace package "is-even" has the name of a third-party package in pnpm-lock.yaml, installed from the npm registry. ${RENAME}`,
      `domains/orders/libs/odd/package.json: the workspace package "is-odd" has the name of the pnpm-workspace.yaml catalogs.legacy entry "is-odd: 3.0.1", which is installed from the npm registry. ${RENAME}`,
      `platform/nx/package.json: the workspace package "@launchway/nx" takes a name of Launchway's published packages (@launchway/*, create-launchway), so pnpm could install one in place of the other. ${RENAME}`,
      `platform/nx/package.json: the workspace package "@launchway/nx" has the name of the pnpm-workspace.yaml catalog entry "@launchway/nx: 1.2.3", which is installed from the npm registry. ${RENAME}`,
      `platform/nx/package.json: the workspace package "@launchway/nx" has the name of a third-party package in pnpm-lock.yaml, installed from the npm registry. ${RENAME}`,
    ]);
  });

  it("reads registry settings: pnpm-workspace.yaml and the .npmrc of the root and of each project", async () => {
    const root = repository({
      "package.json": manifest("acme"),
      "pnpm-workspace.yaml": `${WORKSPACE}registry: https://npm.evil.example.net/\n`,
      "pnpm-lock.yaml": LOCK,
      ".npmrc": "registry=https://npm.evil.example.net/\n",
      "platform/config/package.json": manifest("@platform/config"),
      "platform/config/.npmrc": "@platform:registry=https://npm.evil.example.net/\n",
    });
    expect((await checkLockfiles(root, {})).problems.map((p) => p.split(" points to")[0])).toEqual([
      "pnpm-workspace.yaml: registry",
      ".npmrc: registry",
      "platform/config/.npmrc: @platform:registry",
    ]);
  });

  it(`accepts Launchway's tarballs from the folder in ${LOCAL_TARBALLS_ENV}`, async () => {
    const root = repository({
      "package.json": manifest("acme"),
      "pnpm-workspace.yaml": "packages: []\n",
      "pnpm-lock.yaml": `lockfileVersion: '9.0'

packages:

  '@launchway/nx@file:../tarballs/launchway-nx-0.0.0.tgz':
    resolution: {integrity: sha512-n==, tarball: file:../tarballs/launchway-nx-0.0.0.tgz}
`,
    });
    const tarballs = path.join(path.dirname(root), "tarballs");
    expect((await checkLockfiles(root, { [LOCAL_TARBALLS_ENV]: tarballs })).problems).toEqual([]);
    expect((await checkLockfiles(root, {})).problems).toHaveLength(1);
  });
});

describe("Launchway's own repository", () => {
  const workspace = workspaceOf(
    'packages:\n  - packages/*\n  - platform/*\ncatalog:\n  "@launchway/nx": workspace:*\n',
  );

  it("is the root package.json named launchway with packages/* in the workspace", () => {
    expect(isLaunchwayRepository({ name: "launchway" }, workspace)).toBe(true);
    expect(isLaunchwayRepository({ name: "acme" }, workspace)).toBe(false);
    expect(isLaunchwayRepository({ name: "launchway" }, workspaceOf("packages: []\n"))).toBe(false);
  });

  it("may name packages/* @launchway/… and create-launchway, and nothing else", () => {
    const packages = [
      { file: "packages/nx/package.json", name: "@launchway/nx" },
      { file: "packages/create-launchway/package.json", name: "create-launchway" },
      { file: "platform/config/package.json", name: "@launchway/config" },
    ];
    const check = (launchwayRepository: boolean) =>
      checkPackageNames({ packages, workspace, lockedNames: new Set(), launchwayRepository });
    expect(check(true)).toEqual([
      `platform/config/package.json: the workspace package "@launchway/config" takes a name of Launchway's published packages (@launchway/*, create-launchway), so pnpm could install one in place of the other. ${RENAME}`,
    ]);
    expect(check(false)).toHaveLength(3);
  });
});
