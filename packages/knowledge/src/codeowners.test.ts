import { describe, expect, it } from "vitest";
import { matchCodeowners, ownersOf, parseCodeowners } from "./codeowners.ts";

const rules = parseCodeowners(`# comment
/platform/                 @org/platform
/platform/config/env.ts    @org/cost   # inline comment
*iam*                      @org/security
docs/*.md                  @org/docs
/domains/orders/libs/contracts/
`);

describe("CODEOWNERS", () => {
  it("parses rules and skips comments", () => {
    expect(rules.map((r) => r.pattern)).toEqual([
      "/platform/",
      "/platform/config/env.ts",
      "*iam*",
      "docs/*.md",
      "/domains/orders/libs/contracts/",
    ]);
  });

  it("matches folders, files and unanchored patterns; the last match wins", () => {
    expect(ownersOf(rules, "platform/accounts/main.ts")).toEqual(["@org/platform"]);
    expect(ownersOf(rules, "platform/config/env.ts")).toEqual(["@org/cost"]);
    expect(ownersOf(rules, "platform/")).toEqual(["@org/platform"]);
    expect(ownersOf(rules, "domains/orders/projects/x/infra/src/iam-roles.ts")).toEqual([
      "@org/security",
    ]);
    expect(ownersOf(rules, "docs/design.md")).toEqual(["@org/docs"]);
    expect(ownersOf(rules, "docs/decisions/0001.md")).toEqual([]);
    expect(ownersOf(rules, "packages/common/src/index.ts")).toEqual([]);
  });

  it("treats a pattern without owners as a rule that removes them", () => {
    expect(matchCodeowners(rules, "domains/orders/libs/contracts/events/a.json")?.owners).toEqual(
      [],
    );
  });
});
