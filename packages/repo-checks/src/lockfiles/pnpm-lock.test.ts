import { describe, expect, it } from "vitest";
import { checkPnpmLock, packageName, parsePnpmLock } from "./pnpm-lock.ts";

/** pnpm 12's shape: pnpm itself in a first document, then the workspace. */
function lockfile(packages: string, importers = ""): string {
  return `---
lockfileVersion: '9.0'

importers:

  .:
    configDependencies: {}
    packageManagerDependencies:
      pnpm:
        specifier: 12.30.1
        version: 12.30.1

packages:

  pnpm@12.30.1:
    resolution: {integrity: sha512-pnpm==}
    hasBin: true

---
lockfileVersion: '9.0'

importers:

  .:
    devDependencies:
      '@launchway/nx':
        specifier: 'catalog:'
        version: link:packages/nx
      vitest:
        specifier: 'catalog:'
        version: 5.1.2

  packages/nx:
    dependencies:
      '@launchway/config':
        specifier: 'catalog:'
        version: link:../config

  packages/config: {}
${importers}
packages:

  '@nx/devkit@24.1.1':
    resolution: {integrity: sha512-devkit==}

  vitest@5.1.2:
    resolution: {integrity: sha512-vitest==, tarball: https://registry.npmjs.org/vitest/-/vitest-5.1.2.tgz}
${packages}`;
}

const FIX =
  "npm packages must come from the npm registry (https://registry.npmjs.org/) with an integrity hash: depend on the registry's version instead.";

describe("packageName", () => {
  it.each([
    ["vitest@5.1.2", "vitest"],
    ["@nx/devkit@24.1.1", "@nx/devkit"],
    ["@launchway/nx@file:../x.tgz", "@launchway/nx"],
    ["left-pad", "left-pad"],
  ])("%s is %s", (key, name) => expect(packageName(key)).toBe(name));
});

describe("parsePnpmLock", () => {
  it("reads every document: packages, importers and link: dependencies", () => {
    const lock = parsePnpmLock(lockfile(""));
    expect(lock.packages.map((pkg) => pkg.name)).toEqual(["pnpm", "@nx/devkit", "vitest"]);
    expect(lock.importers).toEqual([".", "packages/nx", "packages/config"]);
    expect(lock.links).toEqual([
      { importer: ".", dependency: "@launchway/nx", target: "packages/nx" },
      { importer: "packages/nx", dependency: "@launchway/config", target: "../config" },
    ]);
  });

  it("fails on YAML it can't read", () => {
    expect(() => parsePnpmLock("packages:\n  a: [\n")).toThrow(/not valid YAML/);
  });
});

describe("checkPnpmLock", () => {
  it("accepts packages from the npm registry with an integrity hash, and links to workspace packages", () => {
    expect(checkPnpmLock(parsePnpmLock(lockfile("")))).toEqual([]);
  });

  it("reports a package without an integrity hash", () => {
    const lock = parsePnpmLock(
      lockfile(
        "\n  left-pad@1.3.0:\n    resolution: {tarball: https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz}\n",
      ),
    );
    expect(checkPnpmLock(lock)).toEqual([
      `pnpm-lock.yaml: left-pad@1.3.0 has no integrity hash. ${FIX}`,
    ]);
  });

  it("reports a tarball from another host", () => {
    const lock = parsePnpmLock(
      lockfile(
        "\n  left-pad@1.3.0:\n    resolution: {integrity: sha512-x==, tarball: https://evil.example.net/left-pad-1.3.0.tgz}\n" +
          "\n  is-odd@https://codeload.github.com/x/is-odd/tar.gz/abc:\n    resolution: {integrity: sha512-y==, tarball: https://codeload.github.com/x/is-odd/tar.gz/abc}\n",
      ),
    );
    expect(checkPnpmLock(lock)).toEqual([
      `pnpm-lock.yaml: left-pad@1.3.0 is downloaded from https://evil.example.net/left-pad-1.3.0.tgz. ${FIX}`,
      `pnpm-lock.yaml: is-odd@https://codeload.github.com/x/is-odd/tar.gz/abc is downloaded from that URL. ${FIX}`,
    ]);
  });

  it("reports git, folder and local-file resolutions", () => {
    const lock = parsePnpmLock(
      lockfile(
        "\n  is-even@git+https://github.com/x/is-even.git#abc123:\n    resolution: {commit: abc123, repo: https://github.com/x/is-even.git, type: git}\n" +
          "\n  local-lib@file:../local-lib:\n    resolution: {directory: ../local-lib, type: directory}\n" +
          "\n  vendored@file:vendor/vendored-1.0.0.tgz:\n    resolution: {integrity: sha512-z==, tarball: file:vendor/vendored-1.0.0.tgz}\n" +
          "\n  node@runtime:26.0.0:\n    resolution: {type: variations, variants: []}\n",
      ),
    );
    expect(checkPnpmLock(lock)).toEqual([
      `pnpm-lock.yaml: is-even@git+https://github.com/x/is-even.git#abc123 comes from a git repository (https://github.com/x/is-even.git#abc123). ${FIX}`,
      `pnpm-lock.yaml: local-lib@file:../local-lib comes from a local folder (../local-lib). ${FIX}`,
      `pnpm-lock.yaml: vendored@file:vendor/vendored-1.0.0.tgz comes from a local file. ${FIX}`,
      `pnpm-lock.yaml: node@runtime:26.0.0 has a "variations" resolution. ${FIX}`,
    ]);
  });

  it("reports a link: to a folder that is not a workspace package", () => {
    const lock = parsePnpmLock(
      lockfile(
        "",
        "\n  sites/web:\n    dependencies:\n      shared:\n        specifier: link:../../../outside\n        version: link:../../../outside\n      '@launchway/config':\n        specifier: 'catalog:'\n        version: link:../../packages/config\n",
      ),
    );
    expect(checkPnpmLock(lock)).toEqual([
      'pnpm-lock.yaml: sites/web links shared to ../../../outside, which is not a package of this workspace. Depend on a workspace package ("workspace:*") or on the npm registry\'s version instead.',
    ]);
  });

  it("names the root importer as the root package", () => {
    const lock = {
      packages: [],
      importers: ["."],
      links: [{ importer: ".", dependency: "shared", target: "../shared" }],
    };
    expect(checkPnpmLock(lock)).toEqual([
      'pnpm-lock.yaml: the root package links shared to ../shared, which is not a package of this workspace. Depend on a workspace package ("workspace:*") or on the npm registry\'s version instead.',
    ]);
  });

  it("accepts local tarballs of Launchway's packages only from the named folder", () => {
    const lock = parsePnpmLock(
      lockfile(
        "\n  '@launchway/nx@file:../tarballs/launchway-nx-0.0.0.tgz':\n    resolution: {integrity: sha512-n==, tarball: file:../tarballs/launchway-nx-0.0.0.tgz}\n" +
          "\n  left-pad@file:../tarballs/left-pad-1.3.0.tgz:\n    resolution: {integrity: sha512-l==, tarball: file:../tarballs/left-pad-1.3.0.tgz}\n" +
          "\n  '@launchway/config@file:../elsewhere/launchway-config-0.0.0.tgz':\n    resolution: {integrity: sha512-c==, tarball: file:../elsewhere/launchway-config-0.0.0.tgz}\n",
      ),
    );
    const local = { folder: "/work/tarballs", root: "/work/repo" };
    expect(checkPnpmLock(lock, "pnpm-lock.yaml", local)).toEqual([
      `pnpm-lock.yaml: left-pad@file:../tarballs/left-pad-1.3.0.tgz comes from a local file. ${FIX}`,
      `pnpm-lock.yaml: @launchway/config@file:../elsewhere/launchway-config-0.0.0.tgz comes from a local file. ${FIX}`,
    ]);
    expect(checkPnpmLock(lock)).toHaveLength(3);
  });
});

describe("checkPnpmLock fails closed", () => {
  it("on entries without an integrity hash, with one it can't read, or on a look-alike host", () => {
    const lock = parsePnpmLock(
      lockfile(
        "\n  bare@1.0.0:\n    resolution: {}\n" +
          "\n  weak@1.0.0:\n    resolution: {integrity: md5-abc}\n" +
          "\n  look-alike@1.0.0:\n    resolution: {integrity: sha512-x==, tarball: https://registry.npmjs.org.evil.example.net/look-alike-1.0.0.tgz}\n" +
          "\n  plain-http@1.0.0:\n    resolution: {integrity: sha512-x==, tarball: http://registry.npmjs.org/plain-http/-/plain-http-1.0.0.tgz}\n",
      ),
    );
    expect(checkPnpmLock(lock)).toEqual([
      `pnpm-lock.yaml: bare@1.0.0 has no integrity hash. ${FIX}`,
      `pnpm-lock.yaml: weak@1.0.0 has an integrity hash this check can't read. ${FIX}`,
      `pnpm-lock.yaml: look-alike@1.0.0 is downloaded from https://registry.npmjs.org.evil.example.net/look-alike-1.0.0.tgz. ${FIX}`,
      `pnpm-lock.yaml: plain-http@1.0.0 is downloaded from http://registry.npmjs.org/plain-http/-/plain-http-1.0.0.tgz. ${FIX}`,
    ]);
  });

  it("on a version with a named registry's prefix, which hides the registry it comes from", () => {
    const lock = parsePnpmLock(
      lockfile("\n  internal-lib@work:2.0.0:\n    resolution: {integrity: sha512-w==}\n"),
    );
    expect(checkPnpmLock(lock)).toEqual([
      `pnpm-lock.yaml: internal-lib@work:2.0.0 is locked at "work:2.0.0", which is not a version of the npm registry (a named registry's prefix or another source). ${FIX}`,
    ]);
  });

  it("on packages or importers that aren't maps", () => {
    expect(() => parsePnpmLock("packages:\n  - a@1.0.0\n")).toThrow(
      "its packages section is not a map",
    );
    expect(() => parsePnpmLock("importers: []\n")).toThrow("its importers section is not a map");
  });
});
