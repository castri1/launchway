import { describe, expect, it } from "vitest";
import { MAIN_RULESET_JSON, mainRulesetCommand } from "./github.ts";

describe("the ruleset that protects main", () => {
  it("is valid JSON with the parameters GitHub requires", () => {
    const ruleset = JSON.parse(MAIN_RULESET_JSON);
    expect(ruleset).toMatchObject({ name: "main", enforcement: "active", target: "branch" });
    expect(ruleset.conditions.ref_name.include).toEqual(["~DEFAULT_BRANCH"]);
    // Admins may merge a pull request without a second person's approval (a single owner can't
    // approve their own), but never push to main directly.
    expect(ruleset.bypass_actors).toEqual([
      { actor_id: 5, actor_type: "RepositoryRole", bypass_mode: "pull_request" },
    ]);
    expect(ruleset.rules.map((rule: { type: string }) => rule.type)).toEqual([
      "deletion",
      "non_fast_forward",
      "pull_request",
    ]);
    expect(ruleset.rules[2].parameters).toEqual({
      required_approving_review_count: 1,
      require_code_owner_review: true,
      dismiss_stale_reviews_on_push: false,
      require_last_push_approval: false,
      required_review_thread_resolution: false,
    });
  });

  it("is created with gh api, from a here document whose EOF starts its line", () => {
    const lines = mainRulesetCommand("acme", "acme-platform");
    expect(lines[0]).toBe(
      "gh api --method POST repos/acme/acme-platform/rulesets --input - <<'EOF'",
    );
    expect(lines.at(-1)).toBe("EOF");
    expect(JSON.parse(lines.slice(1, -1).join("\n"))).toEqual(JSON.parse(MAIN_RULESET_JSON));
  });
});
