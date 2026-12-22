import { describe, expect, it } from "vitest";
import {
  configFromAnswers,
  type LaunchwayAnswers,
  placeholderAccountId,
  validateAnswers,
} from "./answers.ts";
import { isPlaceholderAccountId } from "./index.ts";

const answers: LaunchwayAnswers = {
  name: "acme-platform",
  region: "eu-west-1",
  github: { owner: "acme", repo: "acme-platform" },
  devops: { account: "123456789012", alertEmail: "aws-devops@example.net" },
  environments: [
    { name: "staging", account: "234567890123", alertEmail: "aws-staging@example.net" },
    { name: "prod", alertEmail: "aws-prod@example.net", budgetUsd: 100 },
  ],
  codeowners: ["@acme/platform"],
};

describe("configFromAnswers", () => {
  it("fills in the cheapest safe defaults and an approval before the last environment", () => {
    const config = configFromAnswers(answers);
    expect(config.devops).toEqual({
      account: "123456789012",
      region: "eu-west-1",
      budget: { monthlyUsd: 20, email: "aws-devops@example.net" },
      alertEmail: "aws-devops@example.net",
      github: { owner: "acme", repo: "acme-platform" },
      security: {
        waf: "off",
        cloudTrail: false,
        guardDuty: false,
        securityHub: false,
        inspector: false,
        orgPolicies: false,
      },
    });
    expect(config.environments.map((e) => [e.name, e.account, e.cidr, e.approvalBefore])).toEqual([
      ["staging", "234567890123", "10.10.0.0/16", undefined],
      ["prod", "333333333333", "10.20.0.0/16", true],
    ]);
    const prod = config.environments[1];
    expect(prod?.nat).toBe("none");
    expect(prod?.budget).toEqual({ monthlyUsd: 100, email: "aws-prod@example.net" });
    expect(prod?.events).toEqual({ retentionDays: 1 });
    expect(prod?.accountSetupVersion).toBeUndefined();
    expect(config.pipelines).toEqual({ compute: { build: "arm-small", deploy: "microvm-512mb" } });
  });

  it("gives a single environment no approval", () => {
    const config = configFromAnswers({
      ...answers,
      environments: answers.environments.slice(0, 1),
    });
    expect(config.environments[0]?.approvalBefore).toBeUndefined();
  });

  it("numbers address ranges for four environments without overlap", () => {
    const four = ["dev", "qa", "staging", "prod"].map((name, i) => ({
      name,
      account: `20000000000${i}`,
      alertEmail: "aws@example.net",
    }));
    const config = configFromAnswers({ ...answers, environments: four });
    expect(config.environments.map((e) => e.cidr)).toEqual([
      "10.10.0.0/16",
      "10.20.0.0/16",
      "10.30.0.0/16",
      "10.40.0.0/16",
    ]);
    expect(validateAnswers({ ...answers, environments: four })).toEqual([]);
  });
});

describe("placeholderAccountId", () => {
  it("gives devops and the first two environments IDs the repository refuses to deploy to", () => {
    for (let i = 0; i < 3; i++) expect(isPlaceholderAccountId(placeholderAccountId(i))).toBe(true);
    expect(() => placeholderAccountId(3)).toThrow(/needs its real 12-digit ID/);
  });
});

describe("validateAnswers", () => {
  it("accepts good answers", () => {
    expect(validateAnswers(answers)).toEqual([]);
  });

  it("explains each problem", () => {
    const problems = validateAnswers({
      ...answers,
      name: "Acme Platform",
      codeowners: ["acme"],
      devops: { ...answers.devops, account: "234567890123", budgetUsd: -1 },
    });
    expect(problems).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/name "Acme Platform"/),
        expect.stringMatching(/code owner "acme"/),
        expect.stringMatching(/budget of devops/),
        expect.stringMatching(/234567890123/),
      ]),
    );
  });

  it("needs at least one environment and one code owner", () => {
    expect(validateAnswers({ ...answers, environments: [] })).toEqual([
      "Give at least one environment, such as staging and prod.",
    ]);
    expect(validateAnswers({ ...answers, codeowners: [] })).toContain(
      "Give at least one code owner, such as @your-org/platform or @your-user.",
    );
  });

  it("needs an account ID from the fourth account on", () => {
    const four = ["dev", "qa", "staging", "prod"].map((name) => ({
      name,
      alertEmail: "aws@example.net",
    }));
    expect(validateAnswers({ ...answers, environments: four })).toEqual([
      'Environment "staging": give its 12-digit account ID. Only devops and the first two environments may be left for later.',
      'Environment "prod": give its 12-digit account ID. Only devops and the first two environments may be left for later.',
    ]);
  });
});
