import { describe, expect, it } from "vitest";
import {
  camelCase,
  checkDomainName,
  checkEventName,
  checkProjectName,
  constantCase,
  domainNames,
  kebabCase,
} from "./names.ts";

describe("names", () => {
  it("derives the event names the contracts' generate script uses", () => {
    expect(kebabCase("OrderCreated")).toBe("order-created");
    expect(kebabCase("OrderIDCreated")).toBe("order-id-created");
    expect(constantCase("OrderCreated")).toBe("ORDER_CREATED");
    expect(camelCase("OrderCreated")).toBe("orderCreated");
  });

  it("derives a domain's package and project names", () => {
    expect(domainNames("customer-support")).toEqual({
      domain: "customer-support",
      domainSnake: "customer_support",
      contractsPackage: "@customer-support/contracts",
      contractsPythonPackage: "customer-support-contracts",
      contractsModule: "customer_support_contracts",
      infraProject: "customer-support-infra",
    });
  });

  it("accepts the repository's names and explains the rejected ones", () => {
    expect(() => checkDomainName("billing")).not.toThrow();
    expect(() => checkProjectName("invoice-api2")).not.toThrow();
    expect(() => checkEventName("InvoicePaid")).not.toThrow();
    expect(() => checkDomainName("2fa")).toThrow("kebab-case");
    expect(() => checkDomainName("a_b")).toThrow("kebab-case");
    expect(() => checkProjectName("infra")).toThrow("reserved");
    expect(() => checkProjectName(`a${"-b".repeat(50)}`)).toThrow("CodePipeline");
    expect(() => checkEventName("invoice-paid")).toThrow("PascalCase");
  });
});
