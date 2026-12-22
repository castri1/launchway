import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { findDeployUnits } from "./deploy-units.ts";

const temporary: string[] = [];
afterAll(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A temporary repository with these files (path → content; objects are written as JSON). */
function repo(files: Record<string, unknown>): string {
  const root = mkdtempSync(path.join(tmpdir(), "launchway-deploy-units-"));
  temporary.push(root);
  for (const [file, content] of Object.entries(files)) {
    const absolute = path.join(root, file);
    mkdirSync(path.dirname(absolute), { recursive: true });
    writeFileSync(absolute, typeof content === "string" ? content : JSON.stringify(content));
  }
  return root;
}

function folder(root: string, relative: string): void {
  mkdirSync(path.join(root, relative), { recursive: true });
}

describe("findDeployUnits", () => {
  it("finds projects, domain infra, sites and the pipelines app, sorted by name", () => {
    const root = repo({
      "domains/orders/projects/orders-api/infra/package.json": {
        name: "@orders/orders-api-infra",
        nx: { name: "orders-api-infra" },
      },
      "domains/orders/projects/orders-api/app/package.json": { name: "@orders/orders-api" },
      "domains/orders/infra/package.json": { name: "@orders/infra", nx: { name: "orders-infra" } },
      "domains/billing/projects/invoices/infra/project.json": { name: "invoices-infra" },
      "domains/billing/libs/contracts/package.json": { name: "@billing/contracts" },
      "sites/shop/package.json": { name: "shop-site" },
      "sites/.gitkeep": "",
      "platform/pipelines/package.json": {
        name: "@launchway/platform-pipelines",
        nx: { name: "platform-pipelines" },
      },
      "platform/accounts/package.json": {
        name: "@launchway/platform-accounts",
        nx: { name: "platform-accounts" },
      },
      "platform/config/package.json": { name: "@launchway/config" },
    });

    expect(findDeployUnits(root)).toEqual([
      {
        name: "invoices-infra",
        root: "domains/billing/projects/invoices/infra",
        kind: "project",
        domain: "billing",
      },
      {
        name: "orders-api-infra",
        root: "domains/orders/projects/orders-api/infra",
        kind: "project",
        domain: "orders",
      },
      {
        name: "orders-infra",
        root: "domains/orders/infra",
        kind: "domain-infra",
        domain: "orders",
      },
      { name: "platform-pipelines", root: "platform/pipelines", kind: "pipelines" },
      { name: "shop-site", root: "sites/shop", kind: "site" },
    ]);
  });

  it("returns nothing for an empty repository", () => {
    expect(findDeployUnits(repo({}))).toEqual([]);
  });

  it("skips projects without an infra folder, hidden folders and node_modules", () => {
    const root = repo({
      "domains/orders/projects/docs-only/README.md": "",
      "domains/orders/projects/.cache/infra/package.json": { name: "hidden" },
      "sites/node_modules/x/package.json": { name: "x" },
    });
    expect(findDeployUnits(root)).toEqual([]);
  });

  it("reads the Nx name as Nx does: project.json name, then nx.name, then the package name", () => {
    const root = repo({
      "sites/a/project.json": { name: "from-project-json" },
      "sites/a/package.json": { name: "a-package", nx: { name: "from-nx-name" } },
      "sites/b/package.json": { name: "b-package", nx: { name: "from-nx-name-b" } },
      "sites/c/package.json": { name: "from-package-name" },
      "sites/d/project.json": {},
      "sites/d/package.json": { name: "d-package" },
    });
    expect(findDeployUnits(root).map((unit) => unit.name)).toEqual([
      "d-package",
      "from-nx-name-b",
      "from-package-name",
      "from-project-json",
    ]);
  });

  it("fails for a conventional folder that is not an Nx project, naming the folder and the fix", () => {
    const projectRoot = repo({});
    folder(projectRoot, "domains/orders/projects/orders-api/infra");
    expect(() => findDeployUnits(projectRoot)).toThrow(
      /domains\/orders\/projects\/orders-api\/infra is a project's infra by its folder, but it is not an Nx project.*Fix: add a package\.json/,
    );

    const domainRoot = repo({});
    folder(domainRoot, "domains/orders/infra");
    expect(() => findDeployUnits(domainRoot)).toThrow(/domains\/orders\/infra is a domain's infra/);

    const siteRoot = repo({});
    folder(siteRoot, "sites/shop");
    expect(() => findDeployUnits(siteRoot)).toThrow(/sites\/shop is a site/);

    const pipelinesRoot = repo({});
    folder(pipelinesRoot, "platform/pipelines");
    expect(() => findDeployUnits(pipelinesRoot)).toThrow(/platform\/pipelines is a pipelines app/);
  });

  it("fails when no name can be read", () => {
    const root = repo({ "sites/shop/project.json": {} });
    expect(() => findDeployUnits(root)).toThrow(/sites\/shop has no Nx project name/);
  });

  it("fails for invalid JSON, naming the file", () => {
    const root = repo({ "sites/shop/package.json": "{ not json" });
    expect(() => findDeployUnits(root)).toThrow(/sites\/shop\/package\.json is not valid JSON/);
  });

  it("fails for a name CodePipeline does not accept, and suggests one", () => {
    const scoped = repo({
      "domains/orders/projects/orders-api/infra/package.json": { name: "@orders/orders-api-infra" },
    });
    expect(() => findDeployUnits(scoped)).toThrow(
      /the Nx project name "@orders\/orders-api-infra" cannot be a CodePipeline name.*such as orders-api-infra/,
    );

    const long = repo({ "sites/shop/package.json": { name: "x".repeat(101) } });
    expect(() => findDeployUnits(long)).toThrow(/at most 100 characters/);

    const longest = repo({ "sites/shop/package.json": { name: "x".repeat(100) } });
    expect(findDeployUnits(longest).map((unit) => unit.name)).toEqual(["x".repeat(100)]);
  });

  it("fails when two units have the same name", () => {
    const root = repo({
      "sites/a/package.json": { name: "same" },
      "sites/b/package.json": { name: "same" },
    });
    expect(() => findDeployUnits(root)).toThrow(
      /sites\/a and sites\/b have the same Nx project name "same"/,
    );
  });
});

describe("a unit's pipeline compute", () => {
  const site = (pkg: Record<string, unknown>) =>
    repo({ "sites/shop/package.json": { name: "shop", ...pkg } });

  it("is absent when the package.json names none, so the unit is what it was", () => {
    expect(findDeployUnits(site({}))).toEqual([{ name: "shop", root: "sites/shop", kind: "site" }]);
    expect(findDeployUnits(site({ launchway: {} }))[0]).not.toHaveProperty("compute");
    expect(findDeployUnits(site({ launchway: { compute: {} } }))[0]).not.toHaveProperty("compute");
  });

  it("reads build and deploy from launchway.compute, each on its own", () => {
    expect(
      findDeployUnits(site({ launchway: { compute: { deploy: "microvm-1gb" } } }))[0]?.compute,
    ).toEqual({ deploy: "microvm-1gb" });
    expect(
      findDeployUnits(
        site({ launchway: { compute: { build: "microvm-4gb", deploy: "arm-small" } } }),
      )[0]?.compute,
    ).toEqual({ build: "microvm-4gb", deploy: "arm-small" });
  });

  it("reads it from package.json even when project.json names the project", () => {
    const root = repo({
      "sites/shop/project.json": { name: "shop" },
      "sites/shop/package.json": { launchway: { compute: { build: "microvm-2gb" } } },
    });
    expect(findDeployUnits(root)[0]?.compute).toEqual({ build: "microvm-2gb" });
  });

  it("fails on an unknown compute, naming the file, the key and the valid values", () => {
    expect(() =>
      findDeployUnits(site({ launchway: { compute: { deploy: "microvm-3gb" } } })),
    ).toThrow(
      /sites\/shop\/package\.json: "launchway\.compute\.deploy" is "microvm-3gb", which is not a pipeline compute\. Use one of: arm-small, microvm-512mb, microvm-1gb, microvm-2gb, microvm-4gb, microvm-8gb\./,
    );
    expect(() =>
      findDeployUnits(site({ launchway: { compute: { build: "BUILD_MICROVM_BASE_1GB" } } })),
    ).toThrow(/"launchway\.compute\.build" is "BUILD_MICROVM_BASE_1GB"/);
    expect(() => findDeployUnits(site({ launchway: { compute: { build: null } } }))).toThrow(
      /"launchway\.compute\.build" is null/,
    );
  });

  it("fails on an unknown step or setting, and on the wrong shape", () => {
    expect(() =>
      findDeployUnits(site({ launchway: { compute: { prepare: "microvm-1gb" } } })),
    ).toThrow(
      /"launchway\.compute\.prepare" is not a pipeline step; only "build" and "deploy" are/,
    );
    expect(() => findDeployUnits(site({ launchway: { comptue: {} } }))).toThrow(
      /"launchway\.comptue" is not a Launchway setting/,
    );
    expect(() => findDeployUnits(site({ launchway: "microvm-1gb" }))).toThrow(
      /"launchway" must be an object/,
    );
    expect(() => findDeployUnits(site({ launchway: { compute: "microvm-1gb" } }))).toThrow(
      /"launchway\.compute" must be an object/,
    );
  });
});
