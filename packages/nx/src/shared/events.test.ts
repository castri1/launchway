import { describe, expect, it } from "vitest";
import { exampleOf, matchOf } from "./events.ts";

describe("exampleOf", () => {
  it("fills the required properties of an object", () => {
    expect(
      exampleOf({
        type: "object",
        required: ["id", "at", "count", "tags", "kind"],
        properties: {
          id: { type: "string", minLength: 5 },
          at: { type: "string", format: "date-time" },
          count: { type: "integer", minimum: 3 },
          tags: { type: "array", minItems: 1, items: { type: "string" } },
          kind: { enum: ["a", "b"] },
          optional: { type: "string" },
        },
      }),
    ).toEqual({
      value: { id: "id-1x", at: "2026-12-01T10:00:00Z", count: 3, tags: ["tags-1"], kind: "a" },
      complete: true,
    });
  });

  it("says when it could not satisfy the schema", () => {
    expect(exampleOf({ type: "string", pattern: "^(a|b)$" }).complete).toBe(false);
    expect(exampleOf({ $ref: "#/x" }).complete).toBe(false);
    expect(exampleOf({ type: "string", format: "ipv4" }).complete).toBe(false);
  });
});

describe("matchOf", () => {
  it("writes a string that matches a simple pattern", () => {
    for (const pattern of ["^[A-Z]{3}$", "^[A-Za-z0-9_-]{1,128}$", "^inv-\\d+$", "^\\w*x?$"]) {
      const value = matchOf(pattern);
      expect(value, pattern).toBeDefined();
      expect(new RegExp(pattern).test(value as string), pattern).toBe(true);
    }
  });

  it("gives up on groups and alternatives", () => {
    expect(matchOf("^(ab)+$")).toBeUndefined();
    expect(matchOf("^a|b$")).toBeUndefined();
    expect(matchOf("^[^a]$")).toBeUndefined();
  });
});
