import { describe, expect, it } from "vitest";
import { read, readJson, repository } from "../test-helpers.ts";
import domainGenerator from "./generator.ts";

describe("domain generator", () => {
  it("creates the domain's guide, contracts and infra", async () => {
    const tree = repository();
    await domainGenerator(tree, { name: "billing" });

    for (const file of [
      "AGENTS.md",
      "CLAUDE.md",
      "infra/flags.json",
      "infra/main.ts",
      "infra/src/stack.ts",
      "infra/src/stack.test.ts",
      "libs/contracts/scripts/generate.ts",
      "libs/contracts/scripts/generate.test.ts",
      "libs/contracts/src/index.ts",
      "libs/contracts/events/README.md",
      "libs/contracts/python/src/billing_contracts/__init__.py",
      "libs/contracts/python/src/billing_contracts/generated/__init__.py",
      "libs/contracts/python/src/billing_contracts/py.typed",
      "libs/contracts/python/tests/test_contracts.py",
    ]) {
      expect(tree.exists(`domains/billing/${file}`), file).toBe(true);
    }
    expect(read(tree, "domains/billing/CLAUDE.md")).toBe("@AGENTS.md\n");
    expect(readJson(tree, "domains/billing/infra/flags.json")).toEqual({
      // The test repository develops @launchway/cdk-patterns in packages/, like this one.
      $schema: "../../../packages/cdk-patterns/schemas/flags.schema.json",
      flags: {},
    });
    expect(read(tree, "domains/billing/infra/main.ts")).toContain(
      'launchwayDomainApp({ config, domain: "billing", build })',
    );
  });

  it("names and tags its Nx projects by the repository's rules", async () => {
    const tree = repository();
    await domainGenerator(tree, { name: "billing" });
    expect(readJson(tree, "domains/billing/infra/package.json")).toMatchObject({
      name: "@billing/infra",
      nx: { name: "billing-infra", tags: ["domain:billing", "type:project"] },
      dependencies: {
        "@launchway/cdk-patterns": "catalog:",
        "@platform/config": "workspace:*",
        "aws-cdk-lib": "catalog:",
      },
    });
    expect(
      readJson<{ references: { path: string }[] }>(tree, "domains/billing/infra/tsconfig.json")
        .references,
    ).toEqual([{ path: "../../../packages/cdk-patterns" }, { path: "../../../platform/config" }]);
    expect(readJson(tree, "domains/billing/libs/contracts/package.json")).toMatchObject({
      name: "@billing/contracts",
      nx: { tags: ["domain:billing", "type:contracts"] },
    });
    expect(readJson(tree, "domains/billing/libs/contracts/python/project.json")).toMatchObject({
      name: "billing-contracts",
      tags: ["domain:billing", "type:contracts"],
    });
    expect(read(tree, "domains/billing/libs/contracts/python/pyproject.toml")).toContain(
      'name = "billing-contracts"',
    );
  });

  it("makes the generate script work for any domain, from its folder", async () => {
    const tree = repository();
    await domainGenerator(tree, { name: "billing" });
    const script = read(tree, "domains/billing/libs/contracts/scripts/generate.ts");
    expect(script).not.toContain("orders_contracts");
    expect(script).toContain('const PY_PACKAGE = `${DOMAIN.replaceAll("-", "_")}_contracts`;');
    expect(script).toContain("const COMMAND = `pnpm nx run @${DOMAIN}/contracts:generate`;");
  });

  it("registers the domain in tsconfig.json, the uv workspace, Ruff and CODEOWNERS", async () => {
    const tree = repository();
    await domainGenerator(tree, { name: "customer-support" });
    expect(readJson<{ references: { path: string }[] }>(tree, "tsconfig.json").references).toEqual([
      { path: "./packages/common" },
      { path: "./domains/customer-support/libs/contracts" },
      { path: "./domains/customer-support/infra" },
    ]);
    const pyproject = read(tree, "pyproject.toml");
    expect(pyproject).toContain(
      '  "domains/orders/libs/contracts/python",\n  "domains/customer-support/libs/contracts/python",\n]',
    );
    expect(pyproject).toContain(
      'known-first-party = ["launchway_*", "orders_*", "customer_support_*"]',
    );
    const owners = read(tree, ".github/CODEOWNERS");
    expect(owners).toMatch(/\/domains\/customer-support\/\s+@acme-platform\n/);
    // Above the IAM rules, which must keep winning (the last matching rule wins).
    expect(owners.indexOf("/domains/customer-support/")).toBeLessThan(owners.indexOf("*iam*"));
  });

  it("adds later domains to the same CODEOWNERS section, with the owners given", async () => {
    const tree = repository();
    await domainGenerator(tree, { name: "billing" });
    await domainGenerator(tree, { name: "shipping", owners: "@acme/shipping @acme/ops" });
    const lines = read(tree, ".github/CODEOWNERS").split("\n");
    const billing = lines.findIndex((line) => line.startsWith("/domains/billing/"));
    expect(lines[billing + 1]).toMatch(/^\/domains\/shipping\/\s+@acme\/shipping @acme\/ops$/);
  });

  it("rejects invalid, existing and taken names, and invalid owners", async () => {
    await expect(domainGenerator(repository(), { name: "Billing" })).rejects.toThrow(
      "Invalid domain name",
    );
    await expect(domainGenerator(repository(), { name: "billing--x" })).rejects.toThrow(
      "kebab-case",
    );
    await expect(domainGenerator(repository(), { name: "orders" })).rejects.toThrow(
      'The domain "orders" already exists',
    );
    const tree = repository();
    tree.write(
      "libs/ts/x/package.json",
      JSON.stringify({ name: "x", nx: { name: "billing-infra" } }),
    );
    await expect(domainGenerator(tree, { name: "billing" })).rejects.toThrow(
      'The Nx project name "billing-infra" is already taken by libs/ts/x',
    );
    await expect(
      domainGenerator(repository(), { name: "billing", owners: "not an owner!" }),
    ).rejects.toThrow("Invalid owner");
  });
});
