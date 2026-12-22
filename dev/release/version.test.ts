// Tests of `pnpm packages:version` (version.ts) and the version rules (versions.ts). Run with
// `node --test`, as `pnpm check:packages` does.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, test } from "node:test";
import { type Runner, setVersion, VersionError } from "./version.ts";
import {
  compareVersions,
  distTag,
  lockstepVersion,
  parseVersion,
  refuseVersion,
} from "./versions.ts";

describe("parseVersion", () => {
  test("reads exact semver versions", () => {
    assert.deepEqual(parseVersion("1.2.3"), { major: 1, minor: 2, patch: 3, prerelease: [] });
    assert.deepEqual(parseVersion("0.1.0-rc.1"), {
      major: 0,
      minor: 1,
      patch: 0,
      prerelease: ["rc", 1],
    });
    assert.deepEqual(parseVersion("1.0.0-0a.01b")?.prerelease, ["0a", "01b"]);
  });

  test("refuses anything else", () => {
    for (const text of [
      "",
      "v1.2.3",
      "1.2",
      "1.2.3.4",
      "01.2.3",
      "1.02.3",
      "^1.2.3",
      "~1.2.3",
      "1.2.x",
      "latest",
      "1.2.3+build.1",
      "1.2.3-",
      "1.2.3-01",
      "1.2.3-rc..1",
      " 1.2.3",
      "1.2.3\n",
      "99999999999999999999.0.0",
    ]) {
      assert.equal(parseVersion(text), undefined, JSON.stringify(text));
    }
  });
});

describe("compareVersions", () => {
  test("follows semver precedence", () => {
    // The order given in the semver 2.0 specification, section 11.
    const ordered = [
      "0.0.0",
      "0.0.1-e2e.1.1",
      "0.0.1",
      "0.1.0",
      "1.0.0-alpha",
      "1.0.0-alpha.1",
      "1.0.0-alpha.beta",
      "1.0.0-beta",
      "1.0.0-beta.2",
      "1.0.0-beta.11",
      "1.0.0-rc.1",
      "1.0.0",
      "1.0.1",
      "1.1.0",
      "2.0.0",
      "10.0.0",
    ];
    const parsed = ordered.map((text) => parseVersion(text));
    for (let i = 0; i < parsed.length; i++) {
      for (let j = 0; j < parsed.length; j++) {
        const a = parsed[i];
        const b = parsed[j];
        assert.ok(a !== undefined && b !== undefined);
        assert.equal(
          Math.sign(compareVersions(a, b)),
          Math.sign(i - j),
          `${ordered[i]} vs ${ordered[j]}`,
        );
      }
    }
  });
});

describe("refuseVersion", () => {
  test("accepts a version above 0.0.0 and above the current one", () => {
    assert.equal(refuseVersion("0.0.1", "0.0.0"), undefined);
    assert.equal(refuseVersion("0.1.0", "0.0.0"), undefined);
    assert.equal(refuseVersion("0.1.0-rc.1", "0.0.0"), undefined);
    assert.equal(refuseVersion("0.1.0", "0.1.0-rc.1"), undefined);
    assert.equal(refuseVersion("1.0.0", "0.9.9"), undefined);
  });

  test("refuses 0.0.0 and below", () => {
    for (const version of ["0.0.0", "0.0.0-stage", "0.0.0-rc.1"]) {
      assert.match(refuseVersion(version, "0.0.0") ?? "", /not above 0\.0\.0/, version);
    }
  });

  test("refuses what is not semver", () => {
    for (const version of ["v0.1.0", "0.1", "^0.1.0", "0.1.0+build", "next", ""]) {
      assert.match(refuseVersion(version, "0.0.0") ?? "", /not an exact semver version/, version);
    }
  });

  test("refuses the current version and older ones", () => {
    assert.match(refuseVersion("0.2.0", "0.2.0") ?? "", /not above the packages' current/);
    assert.match(refuseVersion("0.1.9", "0.2.0") ?? "", /not above the packages' current/);
    assert.match(refuseVersion("0.2.0-rc.1", "0.2.0") ?? "", /not above the packages' current/);
  });
});

test("distTag: latest for releases, next for prereleases", () => {
  assert.equal(distTag("1.2.3"), "latest");
  assert.equal(distTag("1.2.3-rc.1"), "next");
});

describe("setVersion", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  /** A repository with three packages and packages/nx/generators.json, all at `version`. */
  function fakeRoot(version = "0.0.0", overrides: Record<string, string> = {}): string {
    const root = mkdtempSync(path.join(tmpdir(), "launchway-version-test-"));
    roots.push(root);
    for (const folder of ["common", "nx", "create-launchway"]) {
      mkdirSync(path.join(root, "packages", folder), { recursive: true });
      const name = folder === "create-launchway" ? folder : `@launchway/${folder}`;
      writeFileSync(
        path.join(root, "packages", folder, "package.json"),
        `${JSON.stringify({ name, version: overrides[folder] ?? version, license: "MIT" }, null, 2)}\n`,
      );
    }
    writeFileSync(
      path.join(root, "packages", "nx", "generators.json"),
      `{\n  "name": "@launchway/nx",\n  "version": "${version}",\n  "generators": { "domain": { "factory": "./dist/domain/generator" } }\n}\n`,
    );
    return root;
  }

  /** Stands in for `nx release version`: sets every package.json, as the fixed group does. */
  function fakeNx(calls: string[][], skip?: string): Runner {
    return (command, args, cwd) => {
      calls.push([command, ...args]);
      const version = args.at(-1) as string;
      for (const folder of ["common", "nx", "create-launchway"]) {
        if (folder === skip) continue;
        const file = path.join(cwd, "packages", folder, "package.json");
        const manifest = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
        writeFileSync(file, `${JSON.stringify({ ...manifest, version }, null, 2)}\n`);
      }
      return { status: 0, output: "" };
    };
  }

  test("runs nx release version for the group and updates generators.json", () => {
    const root = fakeRoot();
    const calls: string[][] = [];
    assert.equal(setVersion(root, "0.1.0", fakeNx(calls)), "0.0.0");
    assert.deepEqual(calls, [["pnpm", "exec", "nx", "release", "version", "0.1.0"]]);
    assert.deepEqual(lockstepVersion(root), { version: "0.1.0" });
    // The rest of generators.json is left as it was.
    assert.equal(
      readFileSync(path.join(root, "packages", "nx", "generators.json"), "utf8"),
      '{\n  "name": "@launchway/nx",\n  "version": "0.1.0",\n  "generators": { "domain": { "factory": "./dist/domain/generator" } }\n}\n',
    );
  });

  test("refuses a bad version before running anything", () => {
    const root = fakeRoot("0.2.0");
    const calls: string[][] = [];
    for (const version of ["0.0.0", "0.2.0", "0.1.0", "v0.3.0", "0.3"]) {
      assert.throws(() => setVersion(root, version, fakeNx(calls)), VersionError, version);
    }
    assert.deepEqual(calls, []);
    assert.deepEqual(lockstepVersion(root), { version: "0.2.0" });
  });

  test("refuses packages that are not in lockstep", () => {
    const root = fakeRoot("0.1.0", { common: "0.0.9" });
    const calls: string[][] = [];
    assert.throws(
      () => setVersion(root, "0.2.0", fakeNx(calls)),
      /do not share one version[\s\S]*packages\/common\/package\.json \(@launchway\/common\): 0\.0\.9/,
    );
    assert.deepEqual(calls, []);
  });

  test("fails when nx leaves a package behind", () => {
    const root = fakeRoot();
    assert.throws(
      () => setVersion(root, "0.1.0", fakeNx([], "create-launchway")),
      /not all at 0\.1\.0[\s\S]*packages\/create-launchway\/package\.json \(create-launchway\): 0\.0\.0/,
    );
  });

  test("fails when nx fails", () => {
    const root = fakeRoot();
    assert.throws(
      () => setVersion(root, "0.1.0", () => ({ status: 1, output: "boom" })),
      /nx release version 0\.1\.0` failed \(exit 1\):\nboom/,
    );
  });
});

describe("pnpm packages:version (the command)", () => {
  const script = path.join(import.meta.dirname, "version.ts");
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });

  test("refuses 0.0.0 and non-semver without touching the repository", () => {
    for (const version of ["0.0.0", "v0.1.0", "0.1"]) {
      const result = run(version);
      assert.equal(result.status, 1, version);
      assert.match(result.stderr, /^packages:version: /, version);
    }
  });

  test("prints its usage without a version", () => {
    assert.equal(run().status, 2);
    assert.equal(run("0.1.0", "0.2.0").status, 2);
    const help = run("--help");
    assert.equal(help.status, 0);
    assert.match(help.stdout, /^Usage: pnpm packages:version <version>/);
  });
});
