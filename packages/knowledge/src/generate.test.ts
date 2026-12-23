import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { generateCatalog, MissingSynthError, mergeByEnvironment } from "./generate.ts";
import { createFixtureRepo } from "./test-fixture.ts";

describe("generateCatalog", async () => {
  const catalog = await generateCatalog(createFixtureRepo());
  const cart = catalog.projects.find((p) => p.name === "cart-api");
  const mailer = catalog.projects.find((p) => p.name === "mailer");

  it("finds domains and projects from the folders, with languages and Nx names", () => {
    expect(catalog.environments).toEqual(["staging", "prod"]);
    expect(catalog.domains.map((d) => d.name)).toEqual(["shop"]);
    expect(catalog.domains[0]?.docs).toEqual(["domains/shop/AGENTS.md"]);
    expect(cart?.language).toBe("typescript");
    expect(mailer?.language).toBe("python");
    expect(cart?.nx).toEqual({ app: "cart-api", infra: "cart-api-infra" });
    expect(cart?.owners).toEqual(["@acme/shop"]);
    expect(cart?.dependsOn).toEqual(["@launchway/cdk-patterns", "@shop/contracts"]);
  });

  it("links producer → event → consumer", () => {
    expect(catalog.edges).toEqual([
      {
        producer: "cart-api",
        event: "ItemAdded",
        source: "shop.cart-api",
        consumer: "mailer",
        subscription: "shop-mailer-item-added",
      },
    ]);
    expect(cart?.publishes).toEqual([
      {
        event: "ItemAdded",
        source: "shop.cart-api",
        schema: "domains/shop/libs/contracts/events/item-added.schema.json",
      },
    ]);
  });

  it("gives routes their public path, from the ProjectApi base path when there is no mapping", () => {
    expect(cart?.apis[0]).toMatchObject({
      id: "Api/Api",
      basePath: "shop/cart",
      basePathFrom: "domains/shop/projects/cart-api/infra/src/stack.ts (ProjectApi basePath)",
      openapi: "domains/shop/projects/cart-api/app/openapi.yaml",
    });
    expect(cart?.routes.map((r) => [r.method, r.path, r.deployed, r.documented])).toEqual([
      ["POST", "/shop/cart/items", true, true],
      ["GET", "/shop/cart/items/{id}", false, true],
    ]);
    expect(cart?.routes[0]).toMatchObject({
      auth: "AWS_IAM",
      handler: "AddItem",
      bodyValidated: true,
    });
    expect(cart?.functions[0]?.triggers).toEqual(["POST /shop/cart/items"]);
    expect(catalog.warnings).toContain(
      "cart-api: GET /shop/cart/items/{id} is in domains/shop/projects/cart-api/app/openapi.yaml but not deployed by the infra.",
    );
  });

  it("lists stores with access and the environments that protect them", () => {
    expect(cart?.stores).toEqual([
      {
        id: "Items",
        type: "dynamodb-table",
        keys: ["id (S, HASH)"],
        accessedBy: [{ by: "AddItem", access: "write" }],
        deletionProtection: ["prod"],
        pointInTimeRecovery: [],
      },
    ]);
    const queue = mailer?.stores.find((s) => s.id === "Worker/Queue");
    expect(queue?.accessedBy).toEqual([{ by: "Worker/Function", access: "read" }]);
    expect(mailer?.stores.find((s) => s.id === "ItemAdded/DeadLetterQueue")?.deadLetterFor).toEqual(
      ["subscription shop-mailer-item-added"],
    );
    expect(mailer?.functions[0]).toMatchObject({
      inVpc: true,
      triggers: ["sqs-queue Worker/Queue"],
    });
    expect(mailer?.alarms).toEqual([
      {
        id: "Worker/DeadLetterAlarm",
        metric: "AWS/SQS ApproximateNumberOfMessagesVisible",
        resource: "Worker/DeadLetterQueue",
      },
    ]);
  });

  it("reads suppressions with where they are declared and in which environments", () => {
    expect(cart?.suppressions).toEqual([
      {
        rule: "AwsSolutions-COG4",
        resource: "Api",
        reason: "IAM authorization is the default in this repository.",
        declaredAt: "packages/cdk-patterns/src/api.ts",
        calledFrom: "domains/shop/projects/cart-api/infra/src/stack.ts",
      },
      {
        rule: "AwsSolutions-DDB3",
        resource: "Items",
        reason: "Staging data can be recreated.",
        declaredAt: "domains/shop/projects/cart-api/infra/src/stack.ts",
        calledFrom: null,
        environments: ["staging"],
      },
    ]);
  });

  it("reads where suppressions are declared when @launchway/cdk-patterns is installed from npm", async () => {
    // CDK's trace folds every frame in node_modules: suppress() and a pattern's own call are not
    // in it. suppress() records its call site, and the catalog reads that.
    const installed = await generateCatalog(createFixtureRepo({ patterns: "installed" }));
    const project = installed.projects.find((p) => p.name === "cart-api");
    expect(
      project?.suppressions.map((s) => [s.rule, s.declaredAt, s.calledFrom, s.environments]),
    ).toEqual([
      [
        "AwsSolutions-COG4",
        "@launchway/cdk-patterns/dist/api.js",
        "domains/shop/projects/cart-api/infra/src/stack.ts",
        undefined,
      ],
      ["AwsSolutions-DDB3", "domains/shop/projects/cart-api/infra/src/stack.ts", null, ["staging"]],
    ]);
  });

  it("reads a suppression's file from the folded trace of a version that recorded no call site", async () => {
    const old = await generateCatalog(createFixtureRepo({ patterns: "installed-without-sites" }));
    const project = old.projects.find((p) => p.name === "cart-api");
    expect(project?.suppressions.map((s) => [s.rule, s.declaredAt, s.calledFrom])).toEqual([
      // A pattern's suppression: the fold names the pattern, not suppress(), so its file is lost.
      ["AwsSolutions-COG4", null, "domains/shop/projects/cart-api/infra/src/stack.ts"],
      ["AwsSolutions-DDB3", "domains/shop/projects/cart-api/infra/src/stack.ts", null],
    ]);
  });

  it("reads the domain's flags, per environment, from the hosted configuration of its infra", () => {
    const shop = catalog.domains[0];
    expect(shop?.flagsFile).toBe("domains/shop/infra/flags.json");
    expect(shop?.flags).toEqual([
      {
        name: "bulk-add",
        description: "POST /items accepts several items at once.",
        environments: { staging: true, prod: false },
      },
      {
        name: "gift-wrap",
        description: "Items can be gift-wrapped.",
        environments: { staging: false, prod: false },
      },
    ]);
    expect(shop?.flagReaders).toEqual(["cart-api"]);
    expect(catalog.projects.find((p) => p.name === "shop-infra")?.nx).toEqual({
      infra: "shop-infra",
    });
  });

  it("finds the functions that may read a domain's flags", () => {
    expect(cart?.readsFlags).toEqual([{ domain: "shop", functions: ["AddItem"] }]);
    expect(mailer?.readsFlags).toEqual([]);
    expect(cart?.functions[0]?.environmentVariables).toContain("LAUNCHWAY_FLAGS_APPLICATION");
    expect(catalog.warnings.filter((w) => /flag/i.test(w))).toEqual([]);
  });

  it("warns when flags.json exists but the templates deploy no feature-flags profile", async () => {
    const undeployed = await generateCatalog(createFixtureRepo({ deployFlags: false }));
    expect(undeployed.domains[0]?.flags).toEqual([]);
    expect(undeployed.domains[0]?.flagReaders).toEqual(["cart-api"]);
    expect(undeployed.warnings).toContain(
      'shop-infra: domains/shop/infra/flags.json exists, but no synthesized template of shop-infra has a feature-flags profile (AWS.AppConfig.FeatureFlags); create it with new DomainFlags(stack, "Flags", { file }) in the domain\'s infra.',
    );
    expect(undeployed.warnings).toContain(
      "cart-api: AddItem may read the flags of domain shop, but domains/shop/infra deploys no feature flags.",
    );
  });

  it("is deterministic", async () => {
    const again = await generateCatalog(createFixtureRepo());
    // The fixture folder differs between runs; nothing in the catalog may depend on it.
    expect(JSON.stringify(again)).toBe(JSON.stringify(catalog));
  });

  it("does not change when lines shift in the stack file or a pattern", async () => {
    const shifted = await generateCatalog(createFixtureRepo({ lineShift: 7 }));
    expect(JSON.stringify(shifted)).toBe(JSON.stringify(catalog));
  });

  it("does not change when the cdk.out was synthesized in another checkout (an Nx cache hit)", async () => {
    // The traces carry the other checkout's absolute paths (frameLocation() in templates.test.ts
    // covers a worktree inside this checkout).
    const other = await generateCatalog(
      createFixtureRepo({ traceRoot: "/elsewhere/main-checkout" }),
    );
    expect(JSON.stringify(other)).toBe(JSON.stringify(catalog));
  });

  it("asks for `pnpm synth` when templates are missing", async () => {
    await expect(generateCatalog(createFixtureRepo({ synthesized: false }))).rejects.toThrow(
      MissingSynthError,
    );
  });
});

describe("event sources", () => {
  it("come from x-launchway-source in the schema, without loading the contracts code", async () => {
    const input = createFixtureRepo();
    writeFileSync(
      path.join(input.repoRoot, "domains/shop/libs/contracts/events/item-added.schema.json"),
      JSON.stringify({
        title: "Item added",
        "x-launchway-source": "shop.cart-api",
        "x-launchway-detail-type": "ItemAdded",
      }),
    );
    const catalog = await generateCatalog({
      ...input,
      importModule: () => Promise.reject(new Error("must not be loaded")),
    });
    expect(catalog.events.map((e) => [e.name, e.source, e.producers])).toEqual([
      ["ItemAdded", "shop.cart-api", ["cart-api"]],
    ]);
    expect(catalog.warnings.filter((w) => w.includes("could not load"))).toEqual([]);
  });
});

describe("mergeByEnvironment", () => {
  it("keeps one entry for equal facts and lists environments for partial ones", () => {
    const merged = mergeByEnvironment(
      [
        { environment: "staging", items: [{ id: "a" }, { id: "b" }] },
        { environment: "prod", items: [{ id: "a" }] },
      ],
      ["staging", "prod"],
      (item) => item.id,
    );
    expect(merged).toEqual([{ id: "a" }, { id: "b", environments: ["staging"] }]);
  });
});
