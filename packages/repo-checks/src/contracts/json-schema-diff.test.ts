import { describe, expect, it } from "vitest";
import { diffEventSchema, type SchemaChange } from "./json-schema-diff.ts";

/** The base version every case changes: an OrderCreated event with a nested object and an array. */
const BASE = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "OrderCreated",
  type: "object",
  required: ["orderId", "customer", "lines", "status"],
  properties: {
    orderId: { type: "string" },
    note: { type: ["string", "null"] },
    status: { type: "string", enum: ["new", "paid"] },
    customer: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string" },
        address: { $ref: "#/$defs/Address" },
      },
    },
    lines: {
      type: "array",
      items: {
        type: "object",
        required: ["sku", "quantity"],
        properties: { sku: { type: "string" }, quantity: { type: "integer" } },
      },
    },
  },
  $defs: {
    Address: {
      type: "object",
      required: ["city"],
      properties: { city: { type: "string" }, zip: { type: "string" } },
    },
  },
};

type Base = typeof BASE;

/** Returns a deep copy of BASE changed by `edit`. */
function revise(edit: (schema: Base) => void): Base {
  const copy = structuredClone(BASE);
  edit(copy);
  return copy;
}

function summary(changes: SchemaChange[]): [string, string, string][] {
  return changes.map((c) => [c.severity, c.kind, c.field]);
}

describe("breaking changes", () => {
  it.each<[string, Base, [string, string, string][]]>([
    [
      "removing a property",
      revise((s) => {
        delete (s.properties as Partial<Base["properties"]>).note;
      }),
      [["breaking", "property-removed", "note"]],
    ],
    [
      "renaming a property (seen as a removal)",
      revise((s) => {
        const props = s.properties as Record<string, unknown>;
        props.orderNumber = props.orderId;
        delete props.orderId;
        s.required = ["orderNumber", "customer", "lines", "status"];
      }),
      [["breaking", "property-removed", "orderId"]],
    ],
    [
      "changing a property's type",
      revise((s) => {
        (s.properties.orderId as { type: string }).type = "integer";
      }),
      [["breaking", "type-changed", "orderId"]],
    ],
    [
      "widening a type to allow null",
      revise((s) => {
        (s.properties.orderId as { type: unknown }).type = ["string", "null"];
      }),
      [["breaking", "type-changed", "orderId"]],
    ],
    [
      "dropping a type constraint",
      revise((s) => {
        delete (s.properties.note as { type?: unknown }).type;
      }),
      [["breaking", "type-changed", "note"]],
    ],
    [
      "making a required property optional",
      revise((s) => {
        s.required = ["orderId", "customer", "lines"];
      }),
      [["breaking", "became-optional", "status"]],
    ],
    [
      "removing a nested property",
      revise((s) => {
        delete (
          s.properties.customer.properties as Partial<Base["properties"]["customer"]["properties"]>
        ).address;
      }),
      [["breaking", "property-removed", "customer.address"]],
    ],
    [
      "making a nested property optional",
      revise((s) => {
        s.properties.customer.required = [];
      }),
      [["breaking", "became-optional", "customer.id"]],
    ],
    [
      "changing the type of a property of array items",
      revise((s) => {
        (s.properties.lines.items.properties.quantity as { type: string }).type = "string";
      }),
      [["breaking", "type-changed", "lines[].quantity"]],
    ],
    [
      "removing a property of array items",
      revise((s) => {
        delete (s.properties.lines.items.properties as Partial<{ sku: unknown }>).sku;
      }),
      [["breaking", "property-removed", "lines[].sku"]],
    ],
    [
      "changing a property behind a $ref",
      revise((s) => {
        s.$defs.Address.required = [];
      }),
      [["breaking", "became-optional", "customer.address.city"]],
    ],
    [
      "inlining a $ref with a different shape",
      revise((s) => {
        (s.properties.customer.properties as Record<string, unknown>).address = {
          type: "object",
          properties: { city: { type: "string" } },
        };
      }),
      [
        ["breaking", "became-optional", "customer.address.city"],
        ["breaking", "property-removed", "customer.address.zip"],
      ],
    ],
  ])("%s", (_name, revision, expected) => {
    expect(summary(diffEventSchema(BASE, revision))).toEqual(expected);
  });

  it("gives the JSON Pointer of the change", () => {
    const [change] = diffEventSchema(
      BASE,
      revise((s) => {
        delete (s.properties.lines.items.properties as Partial<{ sku: unknown }>).sku;
      }),
    );
    expect(change?.pointer).toBe("/properties/lines/items/properties/sku");
    expect(change?.message).toBe('"lines[].sku" was removed (or renamed)');
  });
});

describe("non-breaking changes", () => {
  it.each<[string, Base]>([
    ["no change", structuredClone(BASE)],
    [
      "adding an optional property",
      revise((s) => {
        (s.properties as Record<string, unknown>).channel = { type: "string" };
      }),
    ],
    [
      "adding a required property",
      revise((s) => {
        (s.properties as Record<string, unknown>).currency = { type: "string" };
        s.required.push("currency");
      }),
    ],
    [
      "adding an optional nested property",
      revise((s) => {
        (s.$defs.Address.properties as Record<string, unknown>).country = { type: "string" };
      }),
    ],
    [
      "making an optional property required",
      revise((s) => {
        s.required.push("note");
      }),
    ],
    [
      "narrowing a type (string or null to string)",
      revise((s) => {
        (s.properties.note as { type: unknown }).type = "string";
      }),
    ],
    [
      "removing an enum value",
      revise((s) => {
        s.properties.status.enum = ["new"];
      }),
    ],
    [
      "moving a nested object behind a $ref",
      revise((s) => {
        (s.$defs as Record<string, unknown>).Line = s.properties.lines.items;
        (s.properties.lines as Record<string, unknown>).items = { $ref: "#/$defs/Line" };
      }),
    ],
    [
      "changing a description",
      revise((s) => {
        (s.properties.note as Record<string, unknown>).description = "Free text from the customer";
      }),
    ],
  ])("%s", (_name, revision) => {
    expect(diffEventSchema(BASE, revision)).toEqual([]);
  });
});

describe("warnings", () => {
  it("warns when an enum value is added", () => {
    const changes = diffEventSchema(
      BASE,
      revise((s) => {
        s.properties.status.enum = ["new", "paid", "refunded"];
      }),
    );
    expect(changes).toEqual([
      {
        severity: "warning",
        kind: "enum-widened",
        pointer: "/properties/status/enum",
        field: "status",
        message: '"status" has new enum value(s) "refunded"',
      },
    ]);
  });

  it("warns when an enum is removed", () => {
    const changes = diffEventSchema(
      BASE,
      revise((s) => {
        delete (s.properties.status as { enum?: string[] }).enum;
      }),
    );
    expect(summary(changes)).toEqual([["warning", "enum-widened", "status"]]);
  });

  it("warns when a keyword it does not compare changes", () => {
    const changes = diffEventSchema(
      BASE,
      revise((s) => {
        (s.properties.note as Record<string, unknown>).oneOf = [{ minLength: 1 }];
      }),
    );
    expect(summary(changes)).toEqual([["warning", "not-compared", "note"]]);
  });

  it("warns about a $ref to another file instead of following it", () => {
    const base = { type: "object", properties: { a: { $ref: "./common.schema.json#/Money" } } };
    expect(summary(diffEventSchema(base, base))).toEqual([["warning", "external-ref", "a"]]);
  });
});

describe("number and integer", () => {
  const withQuantity = (type: string) => ({ type: "object", properties: { quantity: { type } } });

  it("treats number to integer as narrowing", () => {
    expect(diffEventSchema(withQuantity("number"), withQuantity("integer"))).toEqual([]);
  });

  it("treats integer to number as a breaking type change", () => {
    expect(summary(diffEventSchema(withQuantity("integer"), withQuantity("number")))).toEqual([
      ["breaking", "type-changed", "quantity"],
    ]);
  });
});

describe("recursive schemas", () => {
  it("compares a self-referencing schema without looping", () => {
    const tree = {
      $ref: "#/$defs/Node",
      $defs: {
        Node: {
          type: "object",
          required: ["name"],
          properties: {
            name: { type: "string" },
            children: { type: "array", items: { $ref: "#/$defs/Node" } },
          },
        },
      },
    };
    const changed = structuredClone(tree);
    changed.$defs.Node.required = [];
    expect(diffEventSchema(tree, tree)).toEqual([]);
    expect(summary(diffEventSchema(tree, changed))).toEqual([
      ["breaking", "became-optional", "name"],
    ]);
  });
});

describe("keywords compared only for equality", () => {
  const withNote = (extra: Record<string, unknown>) => ({
    type: "object",
    properties: {
      note: { type: "string", ...extra },
      lines: { type: "array", items: { type: "string" } },
    },
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ["format", { format: "date" }, { format: "date-time" }],
    ["pattern", {}, { pattern: "^[A-Z]+$" }],
    ["minimum", { minimum: 0 }, { minimum: 1 }],
    ["maximum", { maximum: 10 }, {}],
    ["exclusiveMinimum", {}, { exclusiveMinimum: 0 }],
    ["exclusiveMaximum", { exclusiveMaximum: 5 }, { exclusiveMaximum: 6 }],
    ["minLength", {}, { minLength: 1 }],
    ["maxLength", { maxLength: 10 }, { maxLength: 20 }],
    ["const", {}, { const: "x" }],
    ["default", { default: "a" }, { default: "b" }],
    ["multipleOf", {}, { multipleOf: 2 }],
  ])("warns when %s changes", (keyword, before, after) => {
    const changes = diffEventSchema(withNote(before), withNote(after));
    expect(changes).toEqual([
      {
        severity: "warning",
        kind: "not-compared",
        pointer: `/properties/note/${keyword}`,
        field: "note",
        message: `"${keyword}" changed in "note"; this check does not compare "${keyword}", so review the change by hand`,
      },
    ]);
  });

  it.each<[string, Record<string, unknown>]>([
    ["minItems", { minItems: 1 }],
    ["maxItems", { maxItems: 3 }],
    ["uniqueItems", { uniqueItems: true }],
    ["prefixItems", { prefixItems: [{ type: "string" }] }],
  ])("warns when %s changes on an array", (keyword, extra) => {
    const base = {
      type: "object",
      properties: { lines: { type: "array", items: { type: "string" } } },
    };
    const revision = structuredClone(base);
    Object.assign(revision.properties.lines, extra);
    const changes = diffEventSchema(base, revision);
    expect(summary(changes)).toEqual([["warning", "not-compared", "lines"]]);
    expect(changes[0]?.pointer).toBe(`/properties/lines/${keyword}`);
  });

  it("warns when tuple-form items change, instead of ignoring them", () => {
    const tuple = (second: string) => ({
      type: "object",
      properties: { pair: { type: "array", items: [{ type: "string" }, { type: second }] } },
    });
    expect(diffEventSchema(tuple("number"), tuple("number"))).toEqual([]);
    expect(diffEventSchema(tuple("number"), tuple("string"))).toEqual([
      {
        severity: "warning",
        kind: "not-compared",
        pointer: "/properties/pair/items",
        field: "pair",
        message:
          '"items" (tuple form) changed in "pair"; this check does not compare tuple-form "items", so review the change by hand',
      },
    ]);
  });

  it("warns when items switch between one schema and the tuple form", () => {
    const one = { type: "array", items: { type: "string" } };
    const tuple = { type: "array", items: [{ type: "string" }] };
    expect(summary(diffEventSchema(one, tuple))).toEqual([["warning", "not-compared", ""]]);
  });
});
