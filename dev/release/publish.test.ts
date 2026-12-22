// Tests of the publish step (publish.ts). Run with `node --test`, as `pnpm check:packages` does.
// Nothing here publishes: the runner and the registry lookups are fakes.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, test } from "node:test";
import {
  NPMJS,
  type PackedManifest,
  PublishError,
  publishedIntegrity,
  publishOrder,
  publishTarballs,
  type Runner,
  readTarballs,
  refuseRegistry,
  refuseTag,
  refuseTarballs,
  type Tarball,
  tarballIntegrity,
} from "./publish.ts";
import { readPackages } from "./versions.ts";

const ROOT = path.resolve(import.meta.dirname, "..", "..");

const tarball = (name: string, needs: string[] = [], version = "0.1.0"): Tarball => ({
  file: `/t/${name.replace("@", "").replace("/", "-")}-${version}.tgz`,
  name,
  version,
  needs,
});

/** Checks that every package comes after the packages it needs. */
function assertDependenciesFirst(ordered: readonly Tarball[]): void {
  const seen = new Set<string>();
  for (const item of ordered) {
    for (const need of item.needs) assert.ok(seen.has(need), `${item.name} before ${need}`);
    seen.add(item.name);
  }
}

describe("publishOrder", () => {
  test("puts dependencies first, ties by name", () => {
    const ordered = publishOrder([
      tarball("create-launchway", ["@launchway/config", "@launchway/platform-shared"]),
      tarball("@launchway/platform-shared", ["@launchway/config"]),
      tarball("@launchway/config"),
      tarball("@launchway/common"),
    ]);
    assert.deepEqual(
      ordered.map((item) => item.name),
      ["@launchway/common", "@launchway/config", "@launchway/platform-shared", "create-launchway"],
    );
  });

  test("orders this repository's twelve packages", () => {
    const tarballs = readPackages(ROOT).map((pkg) => {
      const manifest = JSON.parse(
        readFileSync(path.join(ROOT, "packages", pkg.folder, "package.json"), "utf8"),
      ) as Record<string, Record<string, string> | undefined>;
      const names = new Set(readPackages(ROOT).map((other) => other.name));
      const needs = [
        ...new Set(
          [manifest.dependencies, manifest.peerDependencies, manifest.optionalDependencies]
            .flatMap((field) => Object.keys(field ?? {}))
            .filter((name) => names.has(name)),
        ),
      ];
      return tarball(pkg.name, needs);
    });
    assert.equal(tarballs.length, 12);
    const ordered = publishOrder(tarballs);
    assert.equal(ordered.length, 12);
    assertDependenciesFirst(ordered);
  });

  test("publishes @launchway/nx and then create-launchway last: they install the others by version", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "launchway-order-test-"));
    try {
      const manifests: Record<string, PackedManifest> = {
        "a.tgz": { name: "create-launchway", version: "0.1.0" },
        "b.tgz": { name: "@launchway/nx", version: "0.1.0" },
        "c.tgz": { name: "@launchway/zz", version: "0.1.0" },
        "d.tgz": { name: "@launchway/common", version: "0.1.0" },
      };
      for (const file of Object.keys(manifests)) writeFileSync(path.join(dir, file), "");
      const ordered = publishOrder(
        readTarballs(dir, (file) => manifests[path.basename(file)] ?? {}),
      );
      assert.deepEqual(
        ordered.map((item) => item.name),
        ["@launchway/common", "@launchway/zz", "@launchway/nx", "create-launchway"],
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("refuses a cycle", () => {
    assert.throws(
      () => publishOrder([tarball("a", ["b"]), tarball("b", ["a"]), tarball("c")]),
      /cycle[^:]*: a, b\./,
    );
  });
});

describe("refuseTarballs", () => {
  const expected = ["@launchway/common", "create-launchway"];

  test("accepts one tarball per package, all at the version", () => {
    assert.equal(
      refuseTarballs(
        [tarball("@launchway/common"), tarball("create-launchway")],
        expected,
        "0.1.0",
      ),
      undefined,
    );
  });

  test("names what is missing, unexpected or at another version", () => {
    assert.equal(
      refuseTarballs(
        [tarball("@launchway/common", [], "0.0.9"), tarball("@launchway/other")],
        expected,
        "0.1.0",
      ),
      "no tarball for create-launchway; tarballs of packages not in packages/: @launchway/other; @launchway/common is 0.0.9, not 0.1.0.",
    );
  });
});

describe("refuseRegistry", () => {
  const ci = {
    GITHUB_ACTIONS: "true",
    GITHUB_EVENT_NAME: "push",
    GITHUB_REPOSITORY: "example-owner/launchway",
    GITHUB_REF: "refs/tags/v0.1.0",
    GITHUB_WORKFLOW_REF: "example-owner/launchway/.github/workflows/publish.yml@refs/tags/v0.1.0",
  };

  test("allows a registry on this machine, without provenance", () => {
    assert.equal(refuseRegistry("http://127.0.0.1:4873/", false, {}), undefined);
    assert.equal(refuseRegistry("http://localhost:4873/", false, {}), undefined);
    assert.match(
      refuseRegistry("http://127.0.0.1:4873/", true, {}) ?? "",
      /Leave out --provenance/,
    );
  });

  test("allows npmjs only from publish.yml for a v* tag, with provenance", () => {
    assert.equal(refuseRegistry(NPMJS, true, ci), undefined);
    assert.match(refuseRegistry(NPMJS, false, ci) ?? "", /needs --provenance/);
    for (const env of [
      {},
      { ...ci, GITHUB_ACTIONS: undefined },
      { ...ci, GITHUB_EVENT_NAME: "workflow_dispatch" },
      { ...ci, GITHUB_REF: "refs/heads/main" },
      {
        ...ci,
        GITHUB_WORKFLOW_REF: "example-owner/launchway/.github/workflows/other.yml@refs/tags/v0.1.0",
      },
      {
        ...ci,
        GITHUB_WORKFLOW_REF: "someone/fork/.github/workflows/publish.yml@refs/tags/v0.1.0",
      },
    ]) {
      assert.match(
        refuseRegistry(NPMJS, true, env) ?? "",
        /published to npm only by \.github\/workflows\/publish\.yml/,
        JSON.stringify(env),
      );
    }
  });

  test("refuses any other registry", () => {
    for (const registry of ["https://registry.yarnpkg.com/", "http://10.0.0.1:4873/"]) {
      assert.match(refuseRegistry(registry, false, {}) ?? "", /neither a registry on this machine/);
    }
  });
});

describe("publishTarballs", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /**
   * A folder of .tgz files, each holding its own name (so each has its own integrity), and the
   * manifests a fake `read` returns for them.
   */
  function fakeTarballs(manifests: Record<string, PackedManifest>): {
    dir: string;
    read: (file: string) => PackedManifest;
  } {
    const dir = mkdtempSync(path.join(tmpdir(), "launchway-publish-test-"));
    dirs.push(dir);
    for (const file of Object.keys(manifests)) writeFileSync(path.join(dir, file), file);
    return { dir, read: (file) => manifests[path.basename(file)] ?? {} };
  }

  /** The integrity npm records for a fake tarball (its content is its file name). */
  const integrityOf = (file: string) =>
    `sha512-${createHash("sha512").update(file).digest("base64")}`;

  const manifests: Record<string, PackedManifest> = {
    "create-launchway-0.1.0.tgz": {
      name: "create-launchway",
      version: "0.1.0",
      dependencies: { "@launchway/config": "0.1.0", "@inquirer/prompts": "1.0.0" },
    },
    "launchway-config-0.1.0.tgz": { name: "@launchway/config", version: "0.1.0" },
    "launchway-common-0.1.0.tgz": { name: "@launchway/common", version: "0.1.0" },
  };
  const expectedNames = ["@launchway/common", "@launchway/config", "create-launchway"];

  test("publishes in dependency order, skipping versions already published as the same tarball", async () => {
    const { dir, read } = fakeTarballs(manifests);
    const calls: { args: readonly string[]; cwd: string }[] = [];
    const run: Runner = async (_command, args, { cwd }) => {
      calls.push({ args, cwd });
      return { code: 0, output: "" };
    };
    const result = await publishTarballs({
      tarballs: dir,
      expectedNames,
      version: "0.1.0",
      registry: "http://127.0.0.1:4873/",
      provenance: false,
      env: {},
      run,
      read,
      log: () => {},
      publishedIntegrity: async (name) =>
        name === "@launchway/common" ? integrityOf("launchway-common-0.1.0.tgz") : undefined,
    });
    assert.deepEqual(result, {
      published: ["@launchway/config@0.1.0", "create-launchway@0.1.0"],
      skipped: ["@launchway/common@0.1.0"],
    });
    assert.deepEqual(calls, [
      {
        args: [
          "publish",
          path.join(dir, "launchway-config-0.1.0.tgz"),
          "--registry",
          "http://127.0.0.1:4873/",
          "--access",
          "public",
          "--tag",
          "latest",
          "--no-git-checks",
          "--ignore-scripts",
        ],
        cwd: dir,
      },
      {
        args: [
          "publish",
          path.join(dir, "create-launchway-0.1.0.tgz"),
          "--registry",
          "http://127.0.0.1:4873/",
          "--access",
          "public",
          "--tag",
          "latest",
          "--no-git-checks",
          "--ignore-scripts",
        ],
        cwd: dir,
      },
    ]);
  });

  test("adds --provenance and uses the next tag for a prerelease", async () => {
    const { dir, read } = fakeTarballs({
      "launchway-common-1.0.0-rc.1.tgz": { name: "@launchway/common", version: "1.0.0-rc.1" },
    });
    const calls: (readonly string[])[] = [];
    await publishTarballs({
      tarballs: dir,
      expectedNames: ["@launchway/common"],
      version: "1.0.0-rc.1",
      registry: NPMJS,
      provenance: true,
      env: {
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: "push",
        GITHUB_REPOSITORY: "example-owner/launchway",
        GITHUB_REF: "refs/tags/v1.0.0-rc.1",
        GITHUB_WORKFLOW_REF:
          "example-owner/launchway/.github/workflows/publish.yml@refs/tags/v1.0.0-rc.1",
      },
      run: async (_command, args) => {
        calls.push(args);
        return { code: 0, output: "" };
      },
      read,
      log: () => {},
      publishedIntegrity: async () => undefined,
    });
    assert.deepEqual(calls[0]?.slice(-5), [
      "--tag",
      "next",
      "--no-git-checks",
      "--ignore-scripts",
      "--provenance",
    ]);
  });

  test("refuses npmjs when the tag is not v<version>", async () => {
    await assert.rejects(
      publishTarballs({
        tarballs: "/does/not/exist",
        expectedNames,
        version: "0.1.0",
        registry: NPMJS,
        provenance: true,
        env: {
          GITHUB_ACTIONS: "true",
          GITHUB_EVENT_NAME: "push",
          GITHUB_REPOSITORY: "example-owner/launchway",
          GITHUB_REF: "refs/tags/v0.1.1",
          GITHUB_WORKFLOW_REF:
            "example-owner/launchway/.github/workflows/publish.yml@refs/tags/v0.1.1",
        },
        run: async () => assert.fail("must not run"),
      }),
      /run is for refs\/tags\/v0\.1\.1, but the packages are at 0\.1\.0/,
    );
  });

  test("refuses npmjs outside the workflow before reading anything", async () => {
    await assert.rejects(
      publishTarballs({
        tarballs: "/does/not/exist",
        expectedNames,
        version: "0.1.0",
        registry: NPMJS,
        provenance: true,
        env: {},
        run: async () => assert.fail("must not run"),
      }),
      PublishError,
    );
  });

  test("refuses tarballs that are not the release", async () => {
    const { dir, read } = fakeTarballs(manifests);
    await assert.rejects(
      publishTarballs({
        tarballs: dir,
        expectedNames,
        version: "0.2.0",
        registry: "http://127.0.0.1:4873/",
        provenance: false,
        env: {},
        run: async () => assert.fail("must not run"),
        read,
        publishedIntegrity: async () => undefined,
      }),
      /not the release: .*@launchway\/common is 0\.1\.0, not 0\.2\.0/,
    );
  });

  test("publishes nothing when a version already published is another tarball", async () => {
    const { dir, read } = fakeTarballs(manifests);
    const other = integrityOf("something else");
    await assert.rejects(
      publishTarballs({
        tarballs: dir,
        expectedNames,
        version: "0.1.0",
        registry: "http://127.0.0.1:4873/",
        provenance: false,
        env: {},
        run: async () => assert.fail("must not publish anything"),
        read,
        log: () => {},
        // @launchway/common is already there as this tarball; create-launchway, published
        // last, is there as another one.
        publishedIntegrity: async (name) =>
          name === "@launchway/common"
            ? integrityOf("launchway-common-0.1.0.tgz")
            : name === "create-launchway"
              ? other
              : undefined,
      }),
      (error: unknown) => {
        assert.ok(error instanceof PublishError);
        assert.match(
          error.message,
          /already in http:\/\/127\.0\.0\.1:4873\/ is not the tarball here, so nothing was published/,
        );
        assert.ok(
          error.message.includes(
            `create-launchway@0.1.0: the registry has ${other}, create-launchway-0.1.0.tgz is ${integrityOf("create-launchway-0.1.0.tgz")}`,
          ),
          error.message,
        );
        assert.doesNotMatch(error.message, /@launchway\/common@0\.1\.0:/);
        assert.match(error.message, /release it as a new version/);
        return true;
      },
    );
  });

  test("names every version already published as another tarball", async () => {
    const { dir, read } = fakeTarballs(manifests);
    await assert.rejects(
      publishTarballs({
        tarballs: dir,
        expectedNames,
        version: "0.1.0",
        registry: "http://127.0.0.1:4873/",
        provenance: false,
        env: {},
        run: async () => assert.fail("must not publish anything"),
        read,
        publishedIntegrity: async () => integrityOf("another build"),
      }),
      /Versions already in [^\n]* are not the tarballs here[\s\S]*@launchway\/common@0\.1\.0:[\s\S]*@launchway\/config@0\.1\.0:[\s\S]*create-launchway@0\.1\.0:/,
    );
  });

  test("stops at the first failure and says what was published", async () => {
    const { dir, read } = fakeTarballs(manifests);
    await assert.rejects(
      publishTarballs({
        tarballs: dir,
        expectedNames,
        version: "0.1.0",
        registry: "http://127.0.0.1:4873/",
        provenance: false,
        env: {},
        run: async (_command, args) =>
          String(args[1]).includes("create-launchway")
            ? { code: 1, output: "E403 forbidden" }
            : { code: 0, output: "" },
        read,
        log: () => {},
        publishedIntegrity: async () => undefined,
      }),
      /Published so far: @launchway\/common@0\.1\.0, @launchway\/config@0\.1\.0; skipped: none\. Publishing is safe to run again[\s\S]*E403 forbidden/,
    );
  });
});

describe("refuseTag", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function fakeRoot(versions: Record<string, string>): string {
    const root = mkdtempSync(path.join(tmpdir(), "launchway-tag-test-"));
    roots.push(root);
    for (const [folder, version] of Object.entries(versions)) {
      mkdirSync(path.join(root, "packages", folder), { recursive: true });
      writeFileSync(
        path.join(root, "packages", folder, "package.json"),
        JSON.stringify({ name: `@launchway/${folder}`, version }),
      );
    }
    writeFileSync(
      path.join(root, "packages", "nx", "generators.json"),
      JSON.stringify({ version: versions.nx }),
    );
    return root;
  }

  test("accepts v<version> of every package", () => {
    assert.equal(refuseTag(fakeRoot({ common: "0.1.0", nx: "0.1.0" }), "v0.1.0"), undefined);
  });

  test("refuses another tag, 0.0.0, or packages out of lockstep", () => {
    assert.match(
      refuseTag(fakeRoot({ common: "0.1.0", nx: "0.1.0" }), "v0.1.1") ?? "",
      /does not match the packages' version, 0\.1\.0/,
    );
    assert.match(
      refuseTag(fakeRoot({ common: "0.1.0", nx: "0.1.0" }), "0.1.0") ?? "",
      /must be v0\.1\.0/,
    );
    assert.match(
      refuseTag(fakeRoot({ common: "0.0.0", nx: "0.0.0" }), "v0.0.0") ?? "",
      /not above 0\.0\.0/,
    );
    assert.match(
      refuseTag(fakeRoot({ common: "0.1.0", nx: "0.2.0" }), "v0.1.0") ?? "",
      /do not share one version/,
    );
  });

  test("this repository's packages are in lockstep", () => {
    assert.match(refuseTag(ROOT, "v-none") ?? "", /does not match the packages' version/);
  });
});

describe("tarballIntegrity", () => {
  test("is the file's sha512 in Subresource Integrity form, as npm's dist.integrity", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "launchway-integrity-test-"));
    try {
      const file = path.join(dir, "empty.tgz");
      writeFileSync(file, "");
      assert.equal(
        tarballIntegrity(file),
        "sha512-z4PhNX7vuL3xVChQ1m2AB9Yg5AULVxXcg/SpIdNs6c5H0NE8XYXysP+DGNKHfuwvY7kxvUdBeoGlODJ6+SfaPg==",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("publishedIntegrity", () => {
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
    );
  });

  /** A registry on 127.0.0.1 that answers every request with `status` and `body`. */
  async function registry(
    status: number,
    body: unknown,
  ): Promise<{ url: string; paths: string[] }> {
    const paths: string[] = [];
    const server = createServer((request, response) => {
      paths.push(request.url ?? "");
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, paths };
  }

  const integrity = "sha512-abc==";

  test("returns the version's dist.integrity", async () => {
    const { url, paths } = await registry(200, {
      versions: { "0.1.0": { dist: { integrity, shasum: "x" } } },
    });
    assert.equal(await publishedIntegrity(url, "@launchway/common", "0.1.0"), integrity);
    assert.deepEqual(paths, ["/@launchway%2fcommon"]);
  });

  test("is undefined when the package or the version is not in the registry", async () => {
    const missing = await registry(404, { error: "not found" });
    assert.equal(await publishedIntegrity(missing.url, "create-launchway", "0.1.0"), undefined);
    const other = await registry(200, { versions: { "0.0.9": { dist: { integrity } } } });
    assert.equal(await publishedIntegrity(other.url, "create-launchway", "0.1.0"), undefined);
  });

  test("fails when a published version has no sha512 integrity", async () => {
    for (const dist of [{}, { integrity: "sha1-abc=" }]) {
      const { url } = await registry(200, { versions: { "0.1.0": { dist } } });
      await assert.rejects(
        publishedIntegrity(url, "create-launchway", "0.1.0"),
        /lists create-launchway@0\.1\.0 without a sha512 dist\.integrity/,
      );
    }
  });

  test("fails on an unclear answer", async () => {
    const { url } = await registry(500, {});
    await assert.rejects(
      publishedIntegrity(url, "create-launchway", "0.1.0"),
      /answered HTTP 500, so it is unknown whether create-launchway@0\.1\.0 is published/,
    );
  });
});
