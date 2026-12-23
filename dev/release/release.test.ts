// Tests of `pnpm packages:release` (release.ts): its pure parts. Run with `node --test`, as
// `pnpm check:packages` does. The commands themselves call npm, git and gh and are for a person.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  hasPublisher,
  parseTrustList,
  REQUIRED_CHECKS,
  refuseConfirm,
  refuseTagging,
  type TagState,
} from "./release.ts";

const REPO = "example-owner/launchway";

describe("parseTrustList", () => {
  test("reads nothing when there is no trusted publisher", () => {
    assert.deepEqual(parseTrustList(""), []);
    assert.deepEqual(parseTrustList("\n\n"), []);
    assert.deepEqual(parseTrustList("No trust configurations found"), []);
  });

  test("reads the objects npm prints one after another", () => {
    const text = `\n{\n  "id": "a1",\n  "type": "github",\n  "file": "publish.yml",\n  "repository": "${REPO}",\n  "environment": "npm",\n  "permissions": [\n    "createPackage"\n  ]\n}\n\n{\n  "id": "b2",\n  "type": "gitlab",\n  "file": "a {weird} \\"name\\".yml"\n}\n`;
    const configs = parseTrustList(text);
    assert.equal(configs.length, 2);
    assert.equal(configs[0]?.repository, REPO);
    assert.equal(configs[1]?.file, 'a {weird} "name".yml');
  });

  test("ignores what a terminal adds around them, and npm's login block", () => {
    const text = `\u001b[1mnpm\u001b[22m notice tokens are "restricted"\r\n\u280b\u001b[1G\u001b[0KPress ENTER to open in the browser...\r\n{\r\n  "title": "Authenticate your account at",\r\n  "url": "https://www.npmjs.com/auth/cli/x"\r\n}\r\n{\r\n  "type": "github",\r\n  "repository": "${REPO}"\r\n}\r\n`;
    assert.deepEqual(parseTrustList(text), [{ type: "github", repository: REPO }]);
  });

  test("refuses broken output", () => {
    for (const text of ["{", "}", '{"a": "1}', '{"a": }']) {
      assert.throws(() => parseTrustList(text), /Unexpected output/, text);
    }
  });
});

describe("hasPublisher", () => {
  const good = {
    type: "github",
    repository: REPO,
    file: "publish.yml",
    environment: "npm",
    permissions: ["createPackage"],
  };

  test("accepts publish.yml in environment npm with direct publishing", () => {
    assert.equal(hasPublisher([good], REPO), true);
    assert.equal(
      hasPublisher([{ ...good, permissions: ["createStagedPackage", "createPackage"] }], REPO),
      true,
    );
  });

  test("refuses any other repository, workflow, environment or permission", () => {
    assert.equal(hasPublisher([], REPO), false);
    assert.equal(hasPublisher([{ ...good, repository: "someone/else" }], REPO), false);
    assert.equal(hasPublisher([{ ...good, file: "checks.yml" }], REPO), false);
    assert.equal(hasPublisher([{ ...good, environment: undefined }], REPO), false);
    assert.equal(hasPublisher([{ ...good, permissions: ["createStagedPackage"] }], REPO), false);
    assert.equal(hasPublisher([{ ...good, type: "gitlab" }], REPO), false);
  });
});

describe("refuseTagging", () => {
  const green = Object.fromEntries(REQUIRED_CHECKS.map((name) => [name, "success"]));
  const ready: TagState = {
    branch: "main",
    dirty: false,
    head: "a".repeat(40),
    originMain: "a".repeat(40),
    version: "0.1.0",
    tagExists: false,
    checks: green,
  };

  test("tags main's HEAD when it is origin/main, clean, new and green", () => {
    assert.deepEqual(refuseTagging(ready), []);
  });

  test("says what is wrong", () => {
    const problems = refuseTagging({
      branch: "release/v0.1.0",
      dirty: true,
      head: "b".repeat(40),
      originMain: "a".repeat(40),
      version: "0.1.0",
      tagExists: true,
      checks: { checks: "success", "secret-scan": "failure" },
    });
    assert.equal(problems.length, 6);
    assert.match(problems.join("\n"), /git switch main/);
    assert.match(problems.join("\n"), /working tree/);
    assert.match(problems.join("\n"), /git pull/);
    assert.match(problems.join("\n"), /v0\.1\.0 already exists/);
    assert.match(problems.join("\n"), /"secret-scan" on HEAD is failure/);
    assert.match(problems.join("\n"), /"e2e" on HEAD is not finished/);
  });

  test("refuses packages without one version", () => {
    assert.deepEqual(refuseTagging({ ...ready, version: { problem: "they differ" } }), [
      "they differ",
    ]);
  });
});

describe("refuseConfirm", () => {
  test("answers yes only for the exact tag", () => {
    assert.equal(refuseConfirm("v0.1.0", "v0.1.0"), undefined);
    for (const given of ["v0.1.1", "0.1.0", "v0.1.0 ", "V0.1.0", "v0.1"]) {
      assert.match(refuseConfirm(given, "v0.1.0") ?? "", /does not match v0\.1\.0/, given);
    }
  });
});
