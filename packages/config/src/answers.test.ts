import { describe, expect, it } from "vitest";
import {
  configFromAnswers,
  defaultProduction,
  type LaunchwayAnswers,
  placeholderAccountId,
  productionOf,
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
  it("fills in the cheapest safe defaults and marks the last environment production", () => {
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
    expect(
      config.environments.map((e) => [e.name, e.account, e.cidr, e.production, e.approvalBefore]),
    ).toEqual([
      ["staging", "234567890123", "10.10.0.0/16", undefined, undefined],
      ["prod", "333333333333", "10.20.0.0/16", true, true],
    ]);
    const prod = config.environments[1];
    expect(prod?.nat).toBe("none");
    expect(prod?.budget).toEqual({ monthlyUsd: 100, email: "aws-prod@example.net" });
    expect(prod?.events).toEqual({ retentionDays: 1 });
    expect(prod?.accountSetupVersion).toBeUndefined();
    expect(config.pipelines).toEqual({ compute: { build: "arm-small", deploy: "microvm-512mb" } });
  });

  it("makes a single environment production", () => {
    const config = configFromAnswers({
      ...answers,
      environments: answers.environments.slice(0, 1),
    });
    expect(config.environments[0]?.production).toBe(true);
    expect(config.environments[0]?.approvalBefore).toBe(true);
  });

  it("writes production and approvals, wherever production is", () => {
    const list = ["dev", "qa", "staging", "sandbox", "prod"].map((name, i) => ({
      name,
      account: `20000000000${i}`,
      alertEmail: "aws@example.net",
      ...(name === "qa" ? { approvalBefore: true } : {}),
    }));
    const config = configFromAnswers({ ...answers, environments: list });
    expect(config.environments.map((e) => [e.name, e.production, e.approvalBefore])).toEqual([
      ["dev", undefined, undefined],
      ["qa", undefined, true],
      ["staging", undefined, undefined],
      ["sandbox", undefined, undefined],
      ["prod", true, true],
    ]);
    expect(validateAnswers({ ...answers, environments: list })).toEqual([]);
    // Production chosen in the answers wins over the name, and need not be last.
    const marked = list.map((e) => (e.name === "staging" ? { ...e, production: true } : e));
    expect(productionOf(marked)).toEqual(["staging"]);
    const dr = [...list, { name: "dr", account: "200000000009", alertEmail: "aws@example.net" }];
    expect(productionOf(dr)).toEqual(["prod"]);
    expect(validateAnswers({ ...answers, environments: dr })).toEqual([]);
  });
});

describe("defaultProduction", () => {
  const names = (...list: string[]) => list.map((name) => ({ name }));

  it("is the one named prod or production, else the last, as isProduction falls back to", () => {
    expect(defaultProduction(names("staging", "production"))).toBe("production");
    expect(defaultProduction(names("prod", "dr"))).toBe("prod");
    expect(defaultProduction(names("staging", "live"))).toBe("live");
  });

  it("is undefined when both prod and production are there", () => {
    expect(defaultProduction(names("prod", "production"))).toBeUndefined();
  });
});

describe("configFromAnswers with four environments", () => {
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

  it("explains production problems and odd values", () => {
    const environments = ["staging", "prod", "production"].map((name, i) => ({
      name,
      account: `20000000000${i}`,
      alertEmail: "aws@example.net",
    }));
    expect(validateAnswers({ ...answers, environments })).toContain(
      'Both "prod" and "production" are environments: say which one is production (--production <environment>, or production: true in the answers file).',
    );
    const chosen = environments.map((e) => (e.name === "prod" ? { ...e, production: true } : e));
    // "production" is then named like production but not marked: refused too.
    expect(validateAnswers({ ...answers, environments: chosen })).toEqual([
      expect.stringMatching(/^Environment "production" is named like production but isn't marked/),
    ]);
    const both = environments.map((e) => (e.name === "staging" ? e : { ...e, production: true }));
    expect(validateAnswers({ ...answers, environments: both })).toEqual([]);
    const odd = environments.map((env) => ({
      ...env,
      approvalBefore: "yes" as unknown as boolean,
    }));
    expect(validateAnswers({ ...answers, environments: odd })).toContain(
      'Environment "staging": approvalBefore must be true or false.',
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
