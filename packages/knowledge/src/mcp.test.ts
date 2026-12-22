import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateCatalog } from "./generate.ts";
import { createServer } from "./mcp.ts";
import { createFixtureRepo } from "./test-fixture.ts";

describe("launchway MCP server", () => {
  const client = new Client({ name: "test", version: "0.0.0" });
  let repoRoot = "";

  beforeAll(async () => {
    const input = createFixtureRepo();
    repoRoot = input.repoRoot;
    const catalog = await generateCatalog(input);
    const catalogFile = path.join(repoRoot, "catalog.json");
    writeFileSync(catalogFile, JSON.stringify(catalog));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await createServer({ repoRoot, catalogFile }).connect(serverTransport);
    await client.connect(clientTransport);
  });
  afterAll(() => client.close());

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as { type: string; text: string }[])[0]?.text ?? "";
    return { isError: result.isError === true, text, json: () => JSON.parse(text) };
  };

  it("reports Launchway's version, from its package.json", () => {
    const manifest = JSON.parse(
      readFileSync(path.join(import.meta.dirname, "..", "package.json"), "utf8"),
    ) as { version: string };
    expect(client.getServerVersion()).toEqual({ name: "launchway", version: manifest.version });
  });

  it("lists its five read-only tools", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "describe_project",
      "find_event",
      "list_domains",
      "search",
      "who_owns",
    ]);
    expect(tools.every((t) => t.annotations?.readOnlyHint === true)).toBe(true);
  });

  it("list_domains", async () => {
    const domains = (await call("list_domains")).json();
    expect(domains[0]).toMatchObject({ name: "shop", events: ["ItemAdded"] });
    expect(domains[0].projects.map((p: { name: string }) => p.name)).toEqual([
      "cart-api",
      "mailer",
      "shop-infra",
    ]);
    expect(domains[0]).toMatchObject({
      flagsFile: "domains/shop/infra/flags.json",
      flagReaders: ["cart-api"],
    });
    expect(domains[0].flags.map((f: { name: string }) => f.name)).toEqual([
      "bulk-add",
      "gift-wrap",
    ]);
  });

  it("describe_project shows the flags a domain's infra deploys and the flags a project reads", async () => {
    const infra = (await call("describe_project", { name: "shop-infra" })).json();
    expect(infra.definesFlags).toEqual({
      file: "domains/shop/infra/flags.json",
      flags: [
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
      ],
      readers: [{ project: "cart-api", functions: ["AddItem"] }],
    });
    const cart = (await call("describe_project", { name: "cart-api" })).json();
    expect(cart.definesFlags).toBeUndefined();
    expect(cart.readsFlags).toHaveLength(1);
    expect(cart.readsFlags[0]).toMatchObject({ domain: "shop", functions: ["AddItem"] });
    expect(cart.readsFlags[0].flags.map((f: { name: string }) => f.name)).toEqual([
      "bulk-add",
      "gift-wrap",
    ]);
  });

  it("describe_project, by name or Nx name, with its event edges", async () => {
    const project = (await call("describe_project", { name: "cart-api-infra" })).json();
    expect(project.name).toBe("cart-api");
    expect(project.routes[0].path).toBe("/shop/cart/items");
    expect(project.eventsOut).toHaveLength(1);
    const missing = await call("describe_project", { name: "nope" });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("shop/cart-api");
  });

  it("find_event", async () => {
    const [event] = (await call("find_event", { name: "itemadded" })).json();
    expect(event).toMatchObject({
      name: "ItemAdded",
      schema: "domains/shop/libs/contracts/events/item-added.schema.json",
      producers: ["cart-api"],
      consumers: [{ project: "mailer", subscription: "shop-mailer-item-added" }],
    });
    expect((await call("find_event", { name: "Nothing" })).isError).toBe(true);
  });

  it("who_owns, for relative and absolute paths", async () => {
    const owner = (
      await call("who_owns", { path: "domains/shop/projects/mailer/infra/src/stack.ts" })
    ).json();
    expect(owner).toMatchObject({
      owners: ["@acme/shop"],
      domain: "shop",
      project: { name: "mailer", part: "infra" },
    });
    const absolute = (
      await call("who_owns", {
        path: path.join(repoRoot, "domains/shop/libs/contracts/events/x.json"),
      })
    ).json();
    expect(absolute).toMatchObject({ owners: ["@acme/shop-contracts"], domain: "shop" });
  });

  it("search", async () => {
    const hits = (await call("search", { query: "post /shop" })).json();
    expect(hits).toEqual([
      {
        kind: "route",
        name: "POST /shop/cart/items",
        project: "cart-api",
        detail: "Adds an item.",
      },
    ]);
  });

  it("search finds a flag by name or description", async () => {
    const expected = [
      {
        kind: "flag",
        name: "bulk-add",
        project: "shop-infra",
        detail:
          "domain shop; staging on, prod off; read by cart-api. POST /items accepts several items at once.",
      },
    ];
    expect((await call("search", { query: "bulk-add" })).json()).toEqual(expected);
    expect((await call("search", { query: "several items" })).json()).toEqual(expected);
  });

  it("reports a missing catalog with the command that creates it", async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const other = new Client({ name: "test", version: "0.0.0" });
    await createServer({ repoRoot, catalogFile: path.join(repoRoot, "missing.json") }).connect(
      serverTransport,
    );
    await other.connect(clientTransport);
    const result = await other.callTool({ name: "list_domains", arguments: {} });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("pnpm knowledge");
    await other.close();
  });
});
