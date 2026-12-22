import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { decodeSummary, printable } from "./change-summary.ts";

const encode = (s: unknown) => gzipSync(Buffer.from(JSON.stringify(s))).toString("base64");

function valid(): Record<string, unknown> {
  return {
    version: 2,
    unit: "orders-api-infra",
    commit: "a".repeat(40),
    environment: "prod",
    account: "123456789012",
    region: "us-east-1",
    changeSet: "launchway-0f8fad5b-d9cb-469f-a165-70867728950e-12",
    preparedAt: "2026-12-21T10:00:00.000Z",
    stacks: [
      {
        stack: "orders-api-prod",
        stackName: "orders-orders-api-prod",
        changeSetId:
          "arn:aws:cloudformation:us-east-1:123456789012:changeSet/launchway-0f8fad5b-d9cb-469f-a165-70867728950e-12/9b2c1d7e-0000-4000-8000-0123456789ab",
        status: "changes",
        counts: { Add: 1, Modify: 1, Remove: 1 },
        replacements: 1,
        removals: 1,
        changes: [
          { action: "Add", logicalId: "Fn", type: "AWS::Lambda::Function" },
          {
            action: "Modify",
            logicalId: "Table",
            type: "AWS::DynamoDB::Table",
            replacement: "True",
            physicalId: "orders-table",
          },
          { action: "Remove", logicalId: "Old", type: "Custom::Thing", policyAction: "Delete" },
        ],
        omitted: 0,
      },
    ],
  };
}

const stack0 = (s: Record<string, unknown>) =>
  (s.stacks as Record<string, unknown>[])[0] as Record<string, unknown>;
const change = (s: Record<string, unknown>, n: number) =>
  (stack0(s).changes as Record<string, unknown>[])[n] as Record<string, unknown>;

describe("decodeSummary", () => {
  it("reads a well-formed summary", () => {
    expect(decodeSummary(encode(valid())).stacks[0]?.changes).toHaveLength(3);
  });

  it("reads a summary whose changes were all left out", () => {
    const s = valid();
    Object.assign(stack0(s), { changes: [], omitted: 3 });
    expect(decodeSummary(encode(s)).stacks[0]?.omitted).toBe(3);
  });

  const cases: [string, (s: Record<string, unknown>) => void, RegExp][] = [
    [
      "an escape sequence in a logical ID",
      (s) => (change(s, 0).logicalId = "Fn\u001b[2K"),
      /change 1/,
    ],
    ["a carriage return in a physical ID", (s) => (change(s, 1).physicalId = "x\rAdd"), /change 2/],
    [
      "a bidirectional override in a type",
      (s) => (change(s, 0).type = "AWS::\u202eX::Y"),
      /change 1/,
    ],
    ["an unknown action", (s) => (change(s, 0).action = "Nothing"), /change 1/],
    ["an unknown replacement", (s) => (change(s, 1).replacement = "Maybe"), /change 2/],
    ["a malformed stack name", (s) => (stack0(s).stackName = "a\nb"), /stack name/],
    ["a malformed commit", (s) => (s.commit = "main"), /commit/],
    ["a malformed account", (s) => (s.account = "12345"), /account/],
    ["a malformed change set", (s) => (s.changeSet = "launchway-x"), /changeSet/],
    [
      "a change set name without the build number (format 1)",
      (s) => (s.changeSet = "launchway-0f8fad5b-d9cb-469f-a165-70867728950e"),
      /changeSet/,
    ],
    ["a stack without a change set ID", (s) => delete stack0(s).changeSetId, /change set ID/],
    [
      "a change set ID of another account",
      (s) =>
        (stack0(s).changeSetId = String(stack0(s).changeSetId).replace(
          "123456789012",
          "210987654321",
        )),
      /change set ID/,
    ],
    [
      "a change set ID of another change set",
      (s) => (stack0(s).changeSetId = String(stack0(s).changeSetId).replace("-12/", "-13/")),
      /change set ID/,
    ],
    ["the same stack twice", (s) => (s.stacks = [stack0(s), stack0(s)]), /stack 2 twice/],
    ["counts that hide a change", (s) => (stack0(s).counts = { Add: 1, Modify: 1 }), /counts/],
    ["a hidden removal", (s) => (stack0(s).removals = 0), /removal total/],
    [
      "a removal hidden by leaving every change out",
      (s) => Object.assign(stack0(s), { changes: [], omitted: 3, removals: 0 }),
      /removal total/,
    ],
    [
      "a removal relabelled as an add in the counts",
      (s) => (stack0(s).counts = { Add: 2, Modify: 1 }),
      /removal total|Remove count/,
    ],
    ["a hidden replacement", (s) => (stack0(s).replacements = 0), /replacement total/],
    ["changes under a no-changes status", (s) => (stack0(s).status = "no-changes"), /no-changes/],
    [
      "more listed adds than counted",
      (s) => {
        change(s, 1).action = "Add";
        delete change(s, 1).replacement;
        stack0(s).replacements = 0;
      },
      /Add count/,
    ],
    ["a negative count", (s) => (stack0(s).omitted = -1), /omitted/],
  ];
  for (const [name, mutate, message] of cases) {
    it(`refuses ${name}`, () => {
      const s = valid();
      mutate(s);
      expect(() => decodeSummary(encode(s))).toThrow(message);
    });
  }

  it("never puts the bad value in its message", () => {
    const s = valid();
    change(s, 0).logicalId = "\u001b]0;pwned\u0007";
    let message = "";
    try {
      decodeSummary(encode(s));
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/malformed/);
    expect(message).not.toContain("pwned");
  });
});

describe("printable", () => {
  it("drops control characters and bidirectional overrides, keeping line breaks", () => {
    expect(printable("a\u001b[31mb\r\u202ec\nd\te")).toBe("a[31mbc\nde");
  });
});
