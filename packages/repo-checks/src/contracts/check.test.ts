import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { findRepoRoot } from "@launchway/config";
import { afterEach, describe, expect, it } from "vitest";
import { checkContracts, eventName, isCI } from "./check.ts";
import { BaseNotFoundError } from "./git.ts";
import { OasdiffMissingError, oasdiffPath } from "./openapi.ts";

// Installed by the `install-oasdiff` target, which the `test` target depends on.
// The oasdiff that install-oasdiff.sh put in the repository this package is developed in.
const OASDIFF = oasdiffPath(findRepoRoot(import.meta.dirname));
const FIXTURES = path.resolve(import.meta.dirname, "../../fixtures/openapi");

const EVENT = "domains/orders/libs/contracts/events/order-created.schema.json";
const API = "domains/orders/projects/orders-api/app/openapi.yaml";

const ORDER_CREATED = {
  title: "OrderCreated",
  type: "object",
  required: ["orderId", "status"],
  properties: {
    orderId: { type: "string" },
    status: { type: "string", enum: ["new", "paid"] },
    customer: { type: "object", properties: { id: { type: "string" } } },
  },
};

const repos: string[] = [];
afterEach(() => {
  for (const repo of repos.splice(0)) rmSync(repo, { recursive: true, force: true });
});

/** A throwaway git repository with no hooks and a fixed identity. */
function makeRepo() {
  const root = mkdtempSync(path.join(tmpdir(), "repo-checks-contracts-"));
  repos.push(root);
  const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
      cwd: root,
      env,
      encoding: "utf8",
    }).trim();
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  return {
    root,
    git,
    write(file: string, content: unknown) {
      mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
      writeFileSync(
        path.join(root, file),
        typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`,
      );
    },
    remove(file: string) {
      rmSync(path.join(root, file));
    },
    commit(message: string) {
      git("add", "--all");
      git("commit", "--quiet", "--allow-empty", "-m", message);
      return git("rev-parse", "HEAD");
    },
  };
}

function fixture(name: string): string {
  return readFileSync(path.join(FIXTURES, name), "utf8");
}

function check(root: string, base?: string) {
  return checkContracts({ root, base, oasdiff: OASDIFF });
}

describe("base commit", () => {
  it("passes with a note when the repository has no commits", async () => {
    const repo = makeRepo();
    repo.write(EVENT, ORDER_CREATED);
    const report = await check(repo.root);
    expect(report.errors).toEqual([]);
    expect(report.notes).toEqual([
      "No base commit to compare with (the repository has no commits yet): 1 new contract(s), nothing to compare.",
    ]);
  });

  it("passes with a note for a contract that is new since the base", async () => {
    const repo = makeRepo();
    repo.commit("empty");
    repo.git("switch", "--quiet", "-c", "feature");
    repo.write(EVENT, ORDER_CREATED);
    repo.write(API, fixture("base.yaml"));
    const report = await check(repo.root);
    expect(report.errors).toEqual([]);
    expect(report.notes).toContain(`${EVENT}: new contract, nothing to compare.`);
    expect(report.notes).toContain(`${API}: new contract, nothing to compare.`);
  });

  it("compares with the merge-base with main, not with main's latest commit", async () => {
    const repo = makeRepo();
    repo.write(EVENT, ORDER_CREATED);
    const forkPoint = repo.commit("v1");
    repo.git("switch", "--quiet", "-c", "feature");
    repo.git("switch", "--quiet", "main");
    // main moves on and adds a property; the feature branch has not seen it yet.
    repo.write(EVENT, {
      ...ORDER_CREATED,
      properties: { ...ORDER_CREATED.properties, total: { type: "number" } },
    });
    repo.commit("v2 on main");
    repo.git("switch", "--quiet", "feature");
    const report = await check(repo.root);
    expect(report.notes[0]).toBe(
      `Comparing contracts with merge-base with main (${forkPoint.slice(0, 12)}).`,
    );
    expect(report.errors).toEqual([]);
  });

  it("prefers origin/main over main", async () => {
    const repo = makeRepo();
    repo.write(EVENT, ORDER_CREATED);
    const sha = repo.commit("v1");
    repo.git("update-ref", "refs/remotes/origin/main", sha);
    repo.commit("local commit on main");
    const report = await check(repo.root);
    expect(report.notes[0]).toBe(
      `Comparing contracts with merge-base with origin/main (${sha.slice(0, 12)}).`,
    );
  });

  it("uses --base when given", async () => {
    const repo = makeRepo();
    repo.write(EVENT, ORDER_CREATED);
    repo.commit("v1");
    repo.git("tag", "release-1");
    repo.write(EVENT, { ...ORDER_CREATED, required: ["orderId"] });
    repo.commit("v2");
    const report = await check(repo.root, "release-1");
    expect(report.notes[0]).toMatch(/^Comparing contracts with release-1 \(/);
    expect(report.errors).toHaveLength(1);
  });

  it("fails in CI when there is no base commit", async () => {
    const repo = makeRepo();
    repo.write(EVENT, ORDER_CREATED);
    const report = await checkContracts({ root: repo.root, oasdiff: OASDIFF, requireBase: true });
    expect(report.errors).toEqual([
      "No base commit to compare contracts with (the repository has no commits yet), and in CI the check must not pass without one. " +
        "Fix: check out the full history (actions/checkout with fetch-depth: 0) so that origin/main exists, " +
        'or pass the base explicitly, for example `pnpm check:contracts --base "origin/$GITHUB_BASE_REF"` on a pull request.',
    ]);
  });

  it("fails in CI when there is no main or origin/main to compare with", async () => {
    const repo = makeRepo();
    repo.git("switch", "--quiet", "-c", "feature");
    repo.commit("only commit, on a branch");
    const report = await checkContracts({ root: repo.root, oasdiff: OASDIFF, requireBase: true });
    expect(report.errors[0]).toMatch(
      /^No base commit to compare contracts with \(there is no main or origin\/main/,
    );
  });

  it.each([
    [undefined, false],
    ["", false],
    ["false", false],
    ["0", false],
    ["true", true],
    ["1", true],
  ])("treats CI=%j as CI: %s", (value, expected) => {
    expect(isCI(value)).toBe(expected);
  });

  it("fails with a fix when --base does not exist", async () => {
    const repo = makeRepo();
    repo.commit("empty");
    await expect(check(repo.root, "origin/main")).rejects.toThrow(BaseNotFoundError);
    await expect(check(repo.root, "origin/main")).rejects.toThrow(
      /the base ref "origin\/main" does not exist in this clone\. Fix: fetch it first \(for example `git fetch origin main`/,
    );
  });
});

describe("event schemas", () => {
  async function changeEvent(revision: unknown) {
    const repo = makeRepo();
    repo.write(EVENT, ORDER_CREATED);
    repo.commit("v1");
    if (revision === undefined) repo.remove(EVENT);
    else repo.write(EVENT, revision);
    return check(repo.root);
  }

  it("fails on a removed property, with the file, the schema path and the fix", async () => {
    const { customer: _, ...properties } = ORDER_CREATED.properties;
    const report = await changeEvent({ ...ORDER_CREATED, properties });
    expect(report.errors).toEqual([
      `${EVENT} /properties/customer: "customer" was removed (or renamed), which breaks consumers of OrderCreated. ` +
        'Fix: keep "customer" in the schema and keep sending it; to rename it, add the new name as a new property ' +
        "next to the old one (add instead of change), or, if the event really has to change shape, publish a new event " +
        "OrderCreatedV2 next to OrderCreated and stop publishing OrderCreated only once no consumer reads it " +
        '(see docs/design.md section 6, "Changes that span several projects").',
    ]);
  });

  it("fails on a type change in a nested object", async () => {
    const report = await changeEvent({
      ...ORDER_CREATED,
      properties: {
        ...ORDER_CREATED.properties,
        customer: { type: "object", properties: { id: { type: "integer" } } },
      },
    });
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]).toMatch(
      /^domains\/orders\/libs\/contracts\/events\/order-created\.schema\.json \/properties\/customer\/properties\/id: the type of "customer\.id" changed from string to integer, which breaks consumers of OrderCreated\. Fix: keep the type/,
    );
  });

  it("fails on a required property that became optional", async () => {
    const report = await changeEvent({ ...ORDER_CREATED, required: ["orderId"] });
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]).toContain('"status" was required and is now optional');
  });

  it("fails when the schema file is removed", async () => {
    const report = await changeEvent(undefined);
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]).toMatch(
      /^domains\/orders\/libs\/contracts\/events\/order-created\.schema\.json: the event schema was removed, which breaks every consumer of OrderCreated\. Fix: restore it/,
    );
  });

  it("passes on added properties, optional or required", async () => {
    const report = await changeEvent({
      ...ORDER_CREATED,
      required: [...ORDER_CREATED.required, "currency"],
      properties: {
        ...ORDER_CREATED.properties,
        currency: { type: "string" },
        note: { type: "string" },
      },
    });
    expect(report.errors).toEqual([]);
    expect(report.warnings).toEqual([]);
  });

  it("warns, without failing, when an enum value is added", async () => {
    const report = await changeEvent({
      ...ORDER_CREATED,
      properties: {
        ...ORDER_CREATED.properties,
        status: { type: "string", enum: ["new", "paid", "refunded"] },
      },
    });
    expect(report.errors).toEqual([]);
    expect(report.warnings).toEqual([
      `${EVENT} /properties/status/enum: "status" has new enum value(s) "refunded". Consumers may not handle new values: ` +
        "make sure every consumer of OrderCreated accepts unknown values before producers send them.",
    ]);
  });

  it("fails on invalid JSON in the working tree", async () => {
    const report = await changeEvent("{ not json");
    expect(report.errors[0]).toMatch(
      /^domains\/orders\/libs\/contracts\/events\/order-created\.schema\.json is not valid JSON/,
    );
  });

  it("ignores schemas outside domains/*/libs/contracts and under node_modules or cdk.out", async () => {
    const repo = makeRepo();
    for (const file of [
      "packages/common/order.schema.json",
      "node_modules/x/domains/a/libs/contracts/e.schema.json",
      "domains/orders/libs/contracts/node_modules/x/e.schema.json",
      "domains/orders/projects/orders-api/infra/cdk.out/openapi.json",
    ]) {
      repo.write(file, ORDER_CREATED);
    }
    repo.commit("v1");
    for (const file of [
      "packages/common/order.schema.json",
      "domains/orders/libs/contracts/node_modules/x/e.schema.json",
    ]) {
      repo.remove(file);
    }
    const report = await check(repo.root);
    expect(report.errors).toEqual([]);
    expect(report.notes).toHaveLength(1);
  });
});

describe("OpenAPI documents (oasdiff)", () => {
  async function changeApi(revision: string | undefined) {
    const repo = makeRepo();
    repo.write(API, fixture("base.yaml"));
    repo.commit("v1");
    if (revision === undefined) repo.remove(API);
    else repo.write(API, fixture(revision));
    return check(repo.root);
  }

  it("fails on a removed response property", async () => {
    const report = await changeApi("removed-response-property.yaml");
    expect(report.errors).toHaveLength(2);
    expect(report.errors[1]).toMatch(
      /^domains\/orders\/projects\/orders-api\/app\/openapi\.yaml GET \/orders\/\{orderId\}: \[response-required-property-removed\] removed the required property `total` from the response with the `200` status, which breaks existing clients\. Fix: add instead of change/,
    );
  });

  it("fails on a removed endpoint and says to deprecate first", async () => {
    const report = await changeApi("removed-endpoint.yaml");
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]).toContain(
      `${API} GET /orders/{orderId}: [api-path-removed-without-deprecation]`,
    );
    expect(report.errors[0]).toContain("mark it `deprecated: true` first");
  });

  it("passes on an added optional property and a new endpoint", async () => {
    const report = await changeApi("added-property-and-endpoint.yaml");
    expect(report.errors).toEqual([]);
  });

  it("fails when the document is removed", async () => {
    const report = await changeApi(undefined);
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]).toMatch(
      /^domains\/orders\/projects\/orders-api\/app\/openapi\.yaml: the API document was removed/,
    );
  });

  it("follows relative $refs to other files in both versions", async () => {
    const repo = makeRepo();
    const schemas = "domains/orders/projects/orders-api/app/schemas.yaml";
    repo.write(
      API,
      fixture("base.yaml").replace(/"#\/components\/schemas\/Order"/g, '"./schemas.yaml#/Order"'),
    );
    repo.write(
      schemas,
      "Order:\n  type: object\n  required: [orderId]\n  properties:\n    orderId:\n      type: string\n",
    );
    repo.commit("v1");
    repo.write(
      schemas,
      "Order:\n  type: object\n  properties:\n    orderId:\n      type: string\n",
    );
    const report = await check(repo.root);
    expect(report.errors.length).toBeGreaterThan(0);
    expect(report.errors[0]).toContain("[response-property-became-optional]");
  });

  it("ignores an .oasdiff.yaml in the repository that would switch the check off", async () => {
    const repo = makeRepo();
    repo.write(API, fixture("base.yaml"));
    // Without the tool's own --config, oasdiff would read this and exclude every path.
    repo.write(".oasdiff.yaml", 'unmatch-path: ".*"\nfail-on: ""\nerr-ignore: ignore.txt\n');
    repo.write(`${path.dirname(API)}/.oasdiff.yaml`, 'unmatch-path: ".*"\n');
    repo.commit("v1");
    repo.write(API, fixture("removed-endpoint.yaml"));
    const report = await check(repo.root);
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]).toContain("[api-path-removed-without-deprecation]");
  });

  it("explains how to install oasdiff when it is missing", async () => {
    const repo = makeRepo();
    repo.write(API, fixture("base.yaml"));
    repo.commit("v1");
    const run = checkContracts({ root: repo.root, oasdiff: "/nonexistent/.tools/bin/oasdiff" });
    await expect(run).rejects.toThrow(OasdiffMissingError);
    await expect(
      checkContracts({ root: repo.root, oasdiff: "/nonexistent/oasdiff" }),
    ).rejects.toThrow(
      "Fix: run `bash node_modules/@launchway/repo-checks/scripts/install-oasdiff.sh` from the repository root",
    );
  });
});

describe("eventName", () => {
  it.each([
    ["x/order-created.schema.json", { title: "OrderCreated" }, "OrderCreated"],
    ["x/order-created.schema.json", { title: "Order created event" }, "OrderCreated"],
    ["x/invoice_paid.schema.json", undefined, "InvoicePaid"],
  ])("%s with %j is %s", (file, schema, expected) => {
    expect(eventName(file, schema)).toBe(expected);
  });
});
