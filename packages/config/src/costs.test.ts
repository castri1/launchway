import { describe, expect, it } from "vitest";
import { configFromAnswers, type LaunchwayAnswers } from "./answers.ts";
import { accountCosts, FIXED_COSTS, USAGE_COSTS } from "./costs.ts";
import type { LaunchwayConfig } from "./types.ts";

const answers: LaunchwayAnswers = {
  name: "acme-platform",
  region: "us-east-1",
  github: { owner: "acme", repo: "acme-platform" },
  devops: { account: "111111111111", alertEmail: "aws-devops@example.net" },
  environments: [
    { name: "staging", account: "222222222222", alertEmail: "aws-staging@example.net" },
    { name: "prod", account: "333333333333", alertEmail: "aws-prod@example.net" },
  ],
  codeowners: ["@acme/platform"],
};

describe("FIXED_COSTS and USAGE_COSTS", () => {
  it("give every item an estimate and an AWS pricing page", () => {
    for (const item of [...Object.values(FIXED_COSTS), ...USAGE_COSTS]) {
      expect(item.estimate).not.toBe("");
      expect(item.source).toMatch(/^https:\/\/aws\.amazon\.com\/[a-z0-9-]+\/pricing\/$/);
    }
    for (const [id, item] of Object.entries(FIXED_COSTS)) expect(item.id).toBe(id);
  });
});

describe("accountCosts", () => {
  it("is $0 fixed in every account for the config create-launchway writes", () => {
    const costs = accountCosts(configFromAnswers(answers));
    expect(costs.map((c) => [c.name, c.fixedMonthlyUsd, c.fixed.length])).toEqual([
      ["devops", 0, 0],
      ["staging", 0, 0],
      ["prod", 0, 0],
    ]);
    expect(costs[0]?.usage.map((u) => u.label)).toContain("Pipelines (CodePipeline)");
    expect(costs[1]?.usage.map((u) => u.label)).toContain("Lambda");
    expect(costs[1]?.usage.map((u) => u.label)).not.toContain("Pipelines (CodePipeline)");
    expect(costs[0]?.usage.map((u) => u.label)).not.toContain("Lambda");
  });

  it("adds each switch that is on, and marks totals that depend on usage", () => {
    const base = configFromAnswers(answers);
    const [staging, prod] = base.environments;
    const config: LaunchwayConfig = {
      ...base,
      environments: [
        { ...(staging as NonNullable<typeof staging>), nat: "single" },
        {
          ...(prod as NonNullable<typeof prod>),
          nat: "regional",
          hostedZoneId: "Z0123456789ABCDEFGHIJ",
          dnsDomain: "example.com",
          security: { ...(prod as NonNullable<typeof prod>).security, guardDuty: true },
          events: { retentionDays: 7 },
        },
      ],
    };
    const [, stagingCosts, prodCosts] = accountCosts(config);
    expect(stagingCosts?.fixedMonthlyUsd).toBe(36.65);
    expect(stagingCosts?.fixedHasUnknown).toBe(false);
    expect(prodCosts?.fixed.map((f) => f.cost.id)).toEqual([
      "nat-regional",
      "guardduty",
      "hosted-zone",
      "event-retention",
    ]);
    expect(prodCosts?.fixedMonthlyUsd).toBe(110.5);
    expect(prodCosts?.fixedHasUnknown).toBe(true);
  });
});
