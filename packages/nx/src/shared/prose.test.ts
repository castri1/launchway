import { describe, expect, it } from "vitest";
import { item, paragraph } from "./prose.ts";

describe("paragraph", () => {
  it("wraps at the width, joining the lines and spaces it is given", () => {
    expect(paragraph("one two\nthree   four", "", "", 9)).toBe("one two\nthree\nfour");
  });

  it("keeps a word longer than the width whole", () => {
    expect(paragraph("a abcdefghij b", "", "", 5)).toBe("a\nabcdefghij\nb");
  });
});

describe("item", () => {
  it("indents the continuation lines under the text", () => {
    expect(item("one two three", "1.")).toBe("1. one two three");
    expect(paragraph("one two three", "- ", "  ", 9)).toBe("- one two\n  three");
  });
});
