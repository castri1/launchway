import { describe, expect, it } from "vitest";
import { toKebabCase } from "./kebab-case.ts";

describe("toKebabCase", () => {
  it.each([
    ["OrdersApi", "orders-api"],
    ["invoice_worker", "invoice-worker"],
    ["  already-kebab  ", "already-kebab"],
  ])("turns %j into %j", (input, expected) => {
    expect(toKebabCase(input)).toBe(expected);
  });
});
