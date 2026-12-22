import { describe, expect, it } from "vitest";
import domainGenerator from "../domain/generator.ts";
import { read, readJson, repository } from "../test-helpers.ts";
import eventGenerator from "./generator.ts";

const SCHEMA = "domains/billing/libs/contracts/events/invoice-paid.schema.json";

async function billing() {
  const tree = repository();
  await domainGenerator(tree, { name: "billing" });
  return tree;
}

describe("event generator", () => {
  it("writes a minimal schema with the event's place on the bus", async () => {
    const tree = await billing();
    await eventGenerator(tree, { domain: "billing", name: "InvoicePaid", producer: "invoice-api" });
    expect(readJson(tree, SCHEMA)).toEqual({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      title: "InvoicePaid",
      description: "The detail of InvoicePaid, published by billing.invoice-api.",
      "x-launchway-source": "billing.invoice-api",
      "x-launchway-detail-type": "InvoicePaid",
      type: "object",
      required: ["id", "occurredAt"],
      properties: {
        id: expect.objectContaining({ type: "string", minLength: 1 }),
        occurredAt: expect.objectContaining({ type: "string", format: "date-time" }),
      },
    });
  });

  it("exports the generated names from both packages", async () => {
    const tree = await billing();
    await eventGenerator(tree, { domain: "billing", name: "InvoicePaid", producer: "invoice-api" });
    const index = read(tree, "domains/billing/libs/contracts/src/index.ts");
    expect(index).not.toContain("export {};");
    expect(index).toContain(
      'export { INVOICE_PAID, type InvoicePaid, invoicePaidSchema } from "./generated/invoice-paid.ts";',
    );
    const init = read(
      tree,
      "domains/billing/libs/contracts/python/src/billing_contracts/__init__.py",
    );
    expect(init).toContain(
      "from billing_contracts.generated.invoice_paid import INVOICE_PAID_DETAIL_TYPE, INVOICE_PAID_SOURCE, InvoicePaid",
    );
    expect(init).toContain(
      '__all__: list[str] = ["INVOICE_PAID_DETAIL_TYPE", "INVOICE_PAID_SOURCE", "InvoicePaid"]',
    );
  });

  it("adds to an existing domain's exports, in Ruff's __all__ order", async () => {
    const tree = repository();
    tree.write("domains/orders/projects/orders-api/README.md", "");
    await eventGenerator(tree, {
      domain: "orders",
      name: "OrderCancelled",
      producer: "orders-api",
    });
    const init = read(
      tree,
      "domains/orders/libs/contracts/python/src/orders_contracts/__init__.py",
    );
    expect(init).toContain(
      '__all__ = ["ORDER_CANCELLED_DETAIL_TYPE", "ORDER_CANCELLED_SOURCE", "ORDER_CREATED_DETAIL_TYPE", "ORDER_CREATED_SOURCE", "OrderCancelled", "OrderCreated", "Total"]',
    );
    expect(read(tree, "domains/orders/libs/contracts/src/index.ts").split("\n")).toHaveLength(3);
  });

  it("defaults the producer to the domain's only project", async () => {
    const tree = await billing();
    tree.write("domains/billing/projects/invoice-api/README.md", "");
    await eventGenerator(tree, { domain: "billing", name: "InvoicePaid" });
    expect(readJson(tree, SCHEMA)["x-launchway-source"]).toBe("billing.invoice-api");
  });

  it("asks for the producer when the domain has no project or several", async () => {
    const tree = await billing();
    await expect(eventGenerator(tree, { domain: "billing", name: "InvoicePaid" })).rejects.toThrow(
      "Pass --producer <project>",
    );
    tree.write("domains/billing/projects/a/README.md", "");
    tree.write("domains/billing/projects/b/README.md", "");
    await expect(eventGenerator(tree, { domain: "billing", name: "InvoicePaid" })).rejects.toThrow(
      "Projects of billing: a, b.",
    );
  });

  it("rejects unknown domains, invalid and existing names", async () => {
    const tree = await billing();
    await expect(
      eventGenerator(tree, { domain: "nowhere", name: "X", producer: "p" }),
    ).rejects.toThrow('Unknown domain "nowhere"');
    await expect(
      eventGenerator(tree, { domain: "billing", name: "invoicePaid", producer: "p" }),
    ).rejects.toThrow("Invalid event name");
    await expect(
      eventGenerator(tree, { domain: "billing", name: "InvoicePaid", producer: "Invoice_API" }),
    ).rejects.toThrow("Invalid project name");
    await expect(
      eventGenerator(repository(), { domain: "orders", name: "OrderCreated", producer: "x" }),
    ).rejects.toThrow("already has the event OrderCreated");
  });
});
