import { describe, expect, it } from "vitest";
import { addGitHubIds } from "./config-file.ts";
import { MAIN_RULESET, rulesetDifferences } from "./ruleset.ts";

const GITHUB = { owner: "acme", repo: "acme-platform" };
const IDS = { owner: 1111, repo: 2222 };

describe("addGitHubIds", () => {
  it("adds the IDs to the entry the preset writes, and replaces its comment", () => {
    const text = [
      "export const devops = {",
      "  // If GitHub signs this repository's OIDC tokens with its immutable subject, add",
      "  // `ids: { owner: <owner id>, repo: <repo id> }` (see `GitHubRepository` in @launchway/config).",
      '  github: { owner: "acme", repo: "acme-platform" },',
      "};",
      "",
    ].join("\n");
    const edit = addGitHubIds(text, GITHUB, IDS);
    expect(edit).toEqual({
      status: "written",
      text: [
        "export const devops = {",
        "  // This repository's OIDC tokens use GitHub's immutable subject, with these IDs.",
        '  github: { owner: "acme", repo: "acme-platform", ids: { owner: 1111, repo: 2222 } },',
        "};",
        "",
      ].join("\n"),
    });
  });

  it("handles an entry over several lines, and leaves other comments", () => {
    const text =
      'const devops = {\n  // Ours.\n  github: {\n    owner: "acme",\n    repo: "acme-platform",\n  },\n};\n';
    expect(addGitHubIds(text, GITHUB, IDS)).toEqual({
      status: "written",
      text: 'const devops = {\n  // Ours.\n  github: { owner: "acme", repo: "acme-platform", ids: { owner: 1111, repo: 2222 } },\n};\n',
    });
  });

  it.each([
    ["no entry", "const devops = {};\n"],
    ["another repository", 'github: { owner: "acme", repo: "other" },\n'],
    [
      "two entries",
      'github: { owner: "acme", repo: "acme-platform" },\ngithub: { owner: "acme", repo: "acme-platform" },\n',
    ],
    [
      "IDs already there",
      'github: { owner: "acme", repo: "acme-platform", ids: { owner: 1, repo: 2 } },\n',
    ],
    ["a variable", "github: repository,\n"],
  ])("changes nothing for %s", (_, text) => {
    expect(addGitHubIds(text, GITHUB, IDS)).toEqual({ status: "not-found" });
  });
});

describe("rulesetDifferences", () => {
  it("finds none for Launchway's ruleset as GitHub returns it, with its own fields", () => {
    const returned = structuredClone(MAIN_RULESET) as Record<string, unknown> & {
      rules: { type: string; parameters?: Record<string, unknown> }[];
    };
    const pullRequest = returned.rules.find((rule) => rule.type === "pull_request");
    if (pullRequest?.parameters) pullRequest.parameters.allowed_merge_methods = ["merge", "squash"];
    expect(
      rulesetDifferences({ id: 7, source: "acme/acme-platform", _links: {}, ...returned }),
    ).toEqual([]);
  });

  it("names each difference: a value, a missing rule, an extra rule", () => {
    const changed = structuredClone(MAIN_RULESET) as Record<string, unknown> & {
      rules: { type: string; parameters?: Record<string, unknown> }[];
    };
    changed.enforcement = "evaluate";
    changed.rules = changed.rules.filter((rule) => rule.type !== "deletion");
    const pullRequest = changed.rules.find((rule) => rule.type === "pull_request");
    if (pullRequest?.parameters) pullRequest.parameters.require_code_owner_review = false;
    changed.rules.push({ type: "creation" });
    expect(rulesetDifferences(changed)).toEqual([
      'enforcement is "evaluate", not "active"',
      "rule deletion is missing",
      "rule pull_request.require_code_owner_review is false, not true",
      "rule creation is extra (Launchway doesn't set it)",
    ]);
  });
});
