import { describe, expect, it } from "vitest";
import {
  AZ_COUNT,
  accountSetupVersions,
  availabilityZonesOf,
  CHANGE_SET_ROLE_NAME,
  changeSetRoleArn,
  type DevopsAccount,
  defineConfig,
  deployableEnvironments,
  type Environment,
  type EnvironmentConfig,
  findPlaceholders,
  firstNotDeployable,
  getEnvironment,
  hasChangeSetRole,
  isPipelineCompute,
  isProduction,
  needsApproval,
  type PipelinesConfig,
  parseCidr,
  pipelineComputes,
  prepareRoleArnPattern,
  prepareRolePath,
  productionEnvironments,
  validateAccountSetup,
  validateDevops,
  validateEnvironments,
  validatePipelines,
} from "./index.ts";

const off = {
  waf: "off",
  cloudTrail: false,
  guardDuty: false,
  securityHub: false,
  inspector: false,
  orgPolicies: false,
} as const;

function env(overrides: Partial<Environment>): Environment {
  return {
    name: "staging",
    account: "222222222222",
    region: "us-east-1",
    cidr: "10.10.0.0/16",
    nat: "none",
    security: off,
    ...overrides,
  };
}

/** A devops account with valid settings and no placeholder value. */
const devops: DevopsAccount = {
  account: "100000000001",
  region: "us-east-1",
  budget: { monthlyUsd: 20, email: "aws-devops@acme.io" },
  alertEmail: "aws-devops@acme.io",
  github: { owner: "acme", repo: "launchway", ids: { owner: 1001, repo: 2002 } },
  security: off,
};

/** Staging then prod, with every account setup setting, ready for the pipelines. */
const environments: readonly EnvironmentConfig[] = [
  {
    ...env({ account: "200000000002" }),
    budget: { monthlyUsd: 50, email: "aws-staging@acme.io" },
    alertEmail: "aws-staging@acme.io",
    events: { retentionDays: 1 },
  },
  {
    ...env({ name: "prod", account: "300000000003", cidr: "10.20.0.0/16" }),
    approvalBefore: true,
    accountSetupVersion: 1,
    budget: { monthlyUsd: 50, email: "aws-prod@acme.io" },
    alertEmail: "aws-prod@acme.io",
    events: { retentionDays: 1 },
  },
];

const pipelines: PipelinesConfig = { compute: { build: "arm-small", deploy: "microvm-512mb" } };

describe("defineConfig", () => {
  it("returns a valid config unchanged", () => {
    const config = { devops, environments, pipelines };
    expect(defineConfig(config)).toBe(config);
    expect(validateAccountSetup(environments, devops)).toEqual([]);
  });

  it("throws with every problem, naming the file to fix", () => {
    const bad = {
      devops,
      environments: [...environments, { ...(environments[0] as EnvironmentConfig) }],
      pipelines: { compute: { build: "large", deploy: "arm-small" } } as unknown as PipelinesConfig,
    };
    expect(() => defineConfig(bad)).toThrow(
      /platform\/config\/environments\.ts is invalid:\n- .*name is used twice[\s\S]*pipelines\.compute\.build is "large"/,
    );
  });
});

describe("isProduction and needsApproval", () => {
  it("treat the last environment of the list as production, with an approval before it", () => {
    const [staging, prod] = environments as [EnvironmentConfig, EnvironmentConfig];
    expect(isProduction(prod, environments)).toBe(true);
    expect(isProduction(staging, environments)).toBe(false);
    expect(isProduction(staging, [staging])).toBe(true);
    expect(needsApproval(prod, environments)).toBe(true);
    expect(needsApproval(staging, environments)).toBe(false);
    expect(needsApproval({ ...staging, approvalBefore: true }, environments)).toBe(true);
  });
});

describe("getEnvironment", () => {
  it("finds an environment by name", () => {
    expect(getEnvironment(environments, "prod")).toBe(environments[1]);
  });

  it("throws with the valid names for an unknown name", () => {
    expect(() => getEnvironment(environments, "qa")).toThrow(
      /Valid names, in deployment order: staging, prod/,
    );
  });
});

describe("validateEnvironments", () => {
  it("rejects duplicate names and accounts", () => {
    const problems = validateEnvironments([env({}), env({ cidr: "10.20.0.0/16" })], devops);
    expect(problems).toContainEqual(expect.stringMatching(/name is used twice/));
    expect(problems).toContainEqual(expect.stringMatching(/shares the account 222222222222/));
  });

  it("rejects the devops account or name as an environment", () => {
    const problems = validateEnvironments(
      [env({ name: "devops", account: devops.account })],
      devops,
    );
    expect(problems).toContainEqual(expect.stringMatching(/pipelines account, not an environment/));
    expect(problems).toContainEqual(expect.stringMatching(/uses the devops account/));
  });

  it("rejects overlapping and invalid address ranges", () => {
    const problems = validateEnvironments(
      [
        env({}),
        env({ name: "prod", account: "333333333333", cidr: "10.10.128.0/17" }),
        env({ name: "qa", account: "444444444444", cidr: "10.300.0.0/16" }),
      ],
      devops,
    );
    expect(problems).toContainEqual(
      expect.stringMatching(/"prod".*10\.10\.128\.0\/17 overlaps 10\.10\.0\.0\/16 of "staging"/),
    );
    expect(problems).toContainEqual(expect.stringMatching(/"qa".*not an IPv4 address range/));
  });

  it("rejects bad account IDs, regions, switches and origins", () => {
    const problems = validateEnvironments(
      [
        env({
          account: "1234",
          region: "useast1",
          nat: "always" as never,
          security: { ...off, waf: "on" as never },
          allowedOrigins: [
            "https://ok.example.com",
            "http://insecure.example.com",
            "https://x.com/",
          ],
        }),
      ],
      devops,
    );
    expect(problems).toHaveLength(6);
  });

  it("rejects an empty list", () => {
    expect(validateEnvironments([], devops)).toEqual([
      "The environment list is empty: add at least one.",
    ]);
  });
});

describe("parseCidr", () => {
  it("parses ranges and rejects host bits", () => {
    expect(parseCidr("10.10.0.0/16")).toEqual({ start: 168427520, end: 168493055 });
    expect(parseCidr("10.10.1.0/16")).toBeUndefined();
    expect(parseCidr("10.10.0.0/33")).toBeUndefined();
  });
});

function config(overrides: Partial<EnvironmentConfig>): EnvironmentConfig {
  return {
    ...env({}),
    budget: { monthlyUsd: 50, email: "aws-billing@example.com" },
    alertEmail: "aws-alerts@example.com",
    events: { retentionDays: 1 },
    ...overrides,
  };
}

describe("account setup settings", () => {
  it("accept a DNS domain with its hosted zone", () => {
    const e = config({ dnsDomain: "staging.example.com", hostedZoneId: "Z0123456789ABCDEFGHIJ" });
    expect(validateAccountSetup([e], devops)).toEqual([]);
  });

  it("reject a DNS domain without a hosted zone, and the reverse", () => {
    expect(validateEnvironments([config({ dnsDomain: "staging.example.com" })], devops)).toEqual([
      expect.stringMatching(/dnsDomain needs hostedZoneId/),
    ]);
    expect(
      validateEnvironments([config({ hostedZoneId: "Z0123456789ABCDEFGHIJ" })], devops),
    ).toEqual([expect.stringMatching(/hostedZoneId is set without dnsDomain/)]);
  });

  it("reject bad domains, zone IDs, emails, budgets, retention and zones", () => {
    const problems = validateEnvironments(
      [
        config({
          dnsDomain: "Staging.Example.com/",
          hostedZoneId: "zone-1",
          budget: { monthlyUsd: 0, email: "billing" },
          alertEmail: "alerts@",
          events: { retentionDays: 400 },
          availabilityZones: ["us-east-1a", "us-east-1a", "us-west-2b"],
        }),
      ],
      devops,
    );
    for (const pattern of [
      /dnsDomain "Staging\.Example\.com\/" must be a lowercase DNS name/,
      /hostedZoneId "zone-1" is not a Route 53 hosted zone ID/,
      /budget\.monthlyUsd must be a number/,
      /budget\.email "billing" is not an email address/,
      /alertEmail "alerts@" is not an email address/,
      /events\.retentionDays must be a whole number of days from 1 to 365/,
      /availabilityZones must list 3 different zones/,
      /"us-west-2b" is not a zone of us-east-1/,
    ]) {
      expect(problems).toContainEqual(expect.stringMatching(pattern));
    }
    expect(problems).toHaveLength(8);
  });

  it("require budget, alert email and events for the account setup", () => {
    const bare = env({}) as EnvironmentConfig;
    expect(validateAccountSetup([bare], devops)).toEqual([
      'Environment "staging": budget is missing: add budget: { monthlyUsd, email }.',
      'Environment "staging": alertEmail is missing.',
      'Environment "staging": events is missing: add events: { retentionDays: 1 }.',
    ]);
  });
});

describe("project API switches", () => {
  const withWafAndDomain = config({
    security: { ...off, waf: "standard" },
    dnsDomain: "staging.example.com",
    hostedZoneId: "Z0123456789ABCDEFGHIJ",
  });

  it("accept attachWaf and mapToDomain once the WAF module and the domain are set", () => {
    const e = { ...withWafAndDomain, projectApis: { attachWaf: true, mapToDomain: true } };
    expect(validateAccountSetup([e], devops)).toEqual([]);
  });

  it("accept the account resources without the project switches: the first pull request", () => {
    expect(validateAccountSetup([withWafAndDomain], devops)).toEqual([]);
    const e = { ...withWafAndDomain, projectApis: { attachWaf: false, mapToDomain: false } };
    expect(validateAccountSetup([e], devops)).toEqual([]);
  });

  it("reject attachWaf without the WAF module, explaining the two pull requests", () => {
    const problems = validateEnvironments([config({ projectApis: { attachWaf: true } })], devops);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/projectApis\.attachWaf is on but security\.waf is "off"/);
    expect(problems[0]).toMatch(/deploy the account with pnpm account:deploy staging/);
    expect(problems[0]).toMatch(/Then turn on projectApis\.attachWaf in a second pull request/);
  });

  it("reject mapToDomain without dnsDomain, explaining the two pull requests", () => {
    const problems = validateEnvironments([config({ projectApis: { mapToDomain: true } })], devops);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/projectApis\.mapToDomain is on but dnsDomain is not set/);
    expect(problems[0]).toMatch(/deploy the account with pnpm account:deploy staging/);
    expect(problems[0]).toMatch(/Then turn on projectApis\.mapToDomain in a second pull request/);
  });
});

describe("github.ids", () => {
  it("accept positive numeric IDs, or none", () => {
    expect(validateDevops(devops)).toEqual([]);
    const { ids: _ids, ...withoutIds } = devops.github;
    expect(validateDevops({ ...devops, github: withoutIds })).toEqual([]);
  });

  it("reject IDs that are not positive integers", () => {
    for (const ids of [
      { owner: 0, repo: 1 },
      { owner: 1, repo: -5 },
      { owner: 1.5, repo: 2 },
    ]) {
      expect(validateDevops({ ...devops, github: { ...devops.github, ids } })).toContainEqual(
        expect.stringMatching(
          /github\.ids must hold the owner's and the repository's positive numeric IDs/,
        ),
      );
    }
  });
});

describe("deployableEnvironments", () => {
  const at = (name: string, account: string, accountSetupVersion?: number) => ({
    name,
    account,
    region: "us-east-1",
    ...(accountSetupVersion !== undefined ? { accountSetupVersion } : {}),
  });

  it("keeps every environment when none is a placeholder and prod has the change-set role", () => {
    const all = [at("staging", "200000000002"), at("prod", "300000000003", 1)];
    expect(deployableEnvironments(all)).toEqual(all);
    expect(firstNotDeployable(all)).toBeUndefined();
  });

  it("stops before the first placeholder account, so nothing after it is reached either", () => {
    const list = [
      at("dev", "200000000002"),
      at("staging", "222222222222"),
      at("prod", "300000000003", 1),
    ];
    expect(deployableEnvironments(list).map((e) => e.name)).toEqual(["dev"]);
    expect(firstNotDeployable(list)).toEqual({ reason: "placeholder", environment: "staging" });
  });

  it("stops before an environment that needs approval until its account has the change-set role", () => {
    const list = [at("staging", "200000000002"), at("prod", "300000000003")];
    expect(deployableEnvironments(list).map((e) => e.name)).toEqual(["staging"]);
    const stop = firstNotDeployable(list);
    expect(stop).toMatchObject({ reason: "account-setup", environment: "prod" });
    const message = stop?.reason === "account-setup" ? stop.message : "";
    expect(message).toContain("pnpm account:deploy prod");
    expect(message).toContain("accountSetupVersion: 1");
    expect(message).toContain(CHANGE_SET_ROLE_NAME);
    // An earlier environment with approvalBefore is held back the same way, and the rest with it.
    const gated = [
      { ...at("staging", "200000000002"), approvalBefore: true },
      at("prod", "300000000003", 1),
    ];
    expect(deployableEnvironments(gated)).toEqual([]);
    // Without approval, the account setup version doesn't matter.
    expect(
      deployableEnvironments([at("dev", "200000000002"), at("prod", "300000000003", 1)]),
    ).toHaveLength(2);
  });
});

describe("the change-set role", () => {
  it("is named the same in every account, and the Prepare roles of an environment share a path", () => {
    expect(changeSetRoleArn({ account: "300000000003" })).toBe(
      "arn:aws:iam::300000000003:role/platform-change-sets",
    );
    expect(prepareRolePath("prod")).toBe("/pipeline-prepare/prod/");
    expect(prepareRoleArnPattern("100000000001", "prod")).toBe(
      "arn:aws:iam::100000000001:role/pipeline-prepare/prod/*",
    );
  });

  it("is there from account setup version 1", () => {
    expect(accountSetupVersions.changeSetRole).toBe(1);
    expect(hasChangeSetRole({})).toBe(false);
    expect(hasChangeSetRole({ accountSetupVersion: 0 })).toBe(false);
    expect(hasChangeSetRole({ accountSetupVersion: 1 })).toBe(true);
  });

  it("accountSetupVersion must be a whole number up to the latest version", () => {
    for (const bad of [-1, 1.5, 2]) {
      expect(validateEnvironments([env({ accountSetupVersion: bad })], devops)).toContainEqual(
        expect.stringMatching(/accountSetupVersion must be a whole number from 0 to 1/),
      );
    }
    expect(validateEnvironments([env({ accountSetupVersion: 1 })], devops)).toEqual([]);
  });
});

describe("findPlaceholders", () => {
  it("lists every placeholder value, with how to fix it", () => {
    const placeholderDevops = {
      ...devops,
      account: "111111111111",
      budget: { monthlyUsd: 20, email: "aws-billing@example.com" },
      alertEmail: "aws-alerts@example.com",
    };
    expect(findPlaceholders(placeholderDevops)).toEqual([
      "The devops account: the account ID 111111111111 is a placeholder. Put the real 12-digit account ID in platform/config/environments.ts.",
      'The devops account: budget.email "aws-billing@example.com" is a placeholder (example.com is reserved for examples and receives no mail). Use a real shared mailbox.',
      'The devops account: alertEmail "aws-alerts@example.com" is a placeholder (example.com is reserved for examples and receives no mail). Use a real shared mailbox.',
    ]);
    expect(
      findPlaceholders({ ...devops, github: { owner: "example-org", repo: "launchway" } }),
    ).toContain(
      'The devops account: github.owner "example-org" is a placeholder. Use the GitHub organization or user that owns this repository.',
    );
    expect(
      findPlaceholders(
        config({
          account: "222222222222",
          budget: { monthlyUsd: 50, email: "aws-billing@example.com" },
          alertEmail: "aws-alerts@example.com",
        }),
      ),
    ).toEqual([
      'Environment "staging": the account ID 222222222222 is a placeholder. Put the real 12-digit account ID in platform/config/environments.ts.',
      expect.stringMatching(/^Environment "staging": budget\.email "aws-billing@example\.com"/),
      expect.stringMatching(/^Environment "staging": alertEmail "aws-alerts@example\.com"/),
    ]);
  });

  it("recognises example.org and subdomains, in any case", () => {
    const problems = findPlaceholders(
      config({
        account: "123456789012",
        budget: { monthlyUsd: 50, email: "billing@Example.ORG" },
        alertEmail: "alerts@mail.example.com",
      }),
    );
    expect(problems).toHaveLength(2);
    expect(problems[0]).toMatch(/budget\.email "billing@Example\.ORG" is a placeholder/);
    expect(problems[1]).toMatch(/alertEmail "alerts@mail\.example\.com" is a placeholder/);
  });

  it("returns nothing for real settings", () => {
    expect(
      findPlaceholders(
        config({
          account: "123456789012",
          budget: { monthlyUsd: 50, email: "aws-billing@acme.io" },
          alertEmail: "aws-alerts@acme.io",
        }),
      ),
    ).toEqual([]);
    expect(
      findPlaceholders({
        ...devops,
        account: "210987654321",
        budget: { monthlyUsd: 20, email: "aws-billing@acme.io" },
        alertEmail: "aws-alerts@notexample.com",
        github: { owner: "acme", repo: "launchway" },
      }),
    ).toEqual([]);
  });
});

describe("validateDevops", () => {
  it("accepts a valid devops account", () => {
    expect(validateDevops(devops)).toEqual([]);
  });

  it("rejects a bad GitHub repository, emails and a WAF in devops", () => {
    const bad: DevopsAccount = {
      ...devops,
      budget: { monthlyUsd: -1, email: "x" },
      alertEmail: "nobody",
      github: { owner: "-bad-", repo: ".." },
      security: { ...devops.security, waf: "standard" },
    };
    const problems = validateDevops(bad);
    expect(problems).toHaveLength(6);
    expect(problems).toContainEqual(expect.stringMatching(/github\.owner "-bad-"/));
    expect(problems).toContainEqual(expect.stringMatching(/github\.repo "\.\."/));
    expect(problems).toContainEqual(expect.stringMatching(/security\.waf must be "off"/));
  });
});

describe("availabilityZonesOf", () => {
  it("defaults to the region's zones a, b and c, and returns a new array each time", () => {
    const e = config({});
    const zones = availabilityZonesOf(e);
    expect(zones).toEqual(["us-east-1a", "us-east-1b", "us-east-1c"]);
    expect(zones).toHaveLength(AZ_COUNT);
    zones.push("mutated");
    expect(availabilityZonesOf(e)).toHaveLength(AZ_COUNT);
  });

  it("copies a configured list so CDK can't change the config", () => {
    const configured = ["us-east-1b", "us-east-1c", "us-east-1d"] as const;
    const copy = availabilityZonesOf(config({ availabilityZones: configured }));
    expect(copy).toEqual(configured);
    expect(copy).not.toBe(configured);
  });
});

describe("pipelines", () => {
  it("accepts the compute of every step", () => {
    expect(validatePipelines(pipelines)).toEqual([]);
  });

  it("knows EC2 ARM small and the five Lambda MicroVM sizes", () => {
    expect(pipelineComputes).toEqual([
      "arm-small",
      "microvm-512mb",
      "microvm-1gb",
      "microvm-2gb",
      "microvm-4gb",
      "microvm-8gb",
    ]);
    for (const name of pipelineComputes) expect(isPipelineCompute(name)).toBe(true);
    for (const value of ["", "ARM-SMALL", "microvm-3gb", "BUILD_MICROVM_BASE_1GB", "toString", 1]) {
      expect(isPipelineCompute(value)).toBe(false);
    }
  });

  it("accepts any compute for either step", () => {
    expect(
      validatePipelines({ compute: { build: "microvm-2gb", deploy: "microvm-512mb" } }),
    ).toEqual([]);
  });

  it("rejects an unknown or missing compute, naming the step and the valid names", () => {
    const config = { compute: { build: "large", deploy: undefined } } as unknown as PipelinesConfig;
    const problems = validatePipelines(config);
    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain('pipelines.compute.build is "large"');
    expect(problems[0]).toContain("arm-small, microvm-512mb, microvm-1gb");
    expect(problems[1]).toContain("pipelines.compute.deploy is undefined");
    expect(validatePipelines({} as PipelinesConfig)).toHaveLength(2);
  });
});

describe("production", () => {
  const named = (name: string, i: number, extra: Partial<Environment> = {}): Environment =>
    env({ name, account: `20000000000${i}`, cidr: `10.${10 * (i + 1)}.0.0/16`, ...extra });
  const devopsAccount = { account: "100000000001", region: "us-east-1" };
  const list = (
    overrides: Record<string, Partial<Environment>> = {},
    names = ["staging", "prod", "dr"],
  ) => names.map((name, i) => named(name, i, overrides[name]));

  it("is the environments marked, wherever they are, else the last one", () => {
    const marked = list({ prod: { production: true } });
    expect(validateEnvironments(marked, devopsAccount)).toEqual([]);
    expect(productionEnvironments(marked).map((e) => e.name)).toEqual(["prod"]);
    const [staging, prod, dr] = marked as [Environment, Environment, Environment];
    expect(isProduction(prod, marked)).toBe(true);
    expect(isProduction(dr, marked)).toBe(false);
    expect(needsApproval(prod, marked)).toBe(true);
    expect(needsApproval(dr, marked)).toBe(false);
    expect(needsApproval(staging, marked)).toBe(false);
    expect(needsApproval({ ...dr, approvalBefore: true }, marked)).toBe(true);
    // Several production environments.
    const both = list({ prod: { production: true }, dr: { production: true } });
    expect(productionEnvironments(both).map((e) => e.name)).toEqual(["prod", "dr"]);
    // None marked: the last one, as in repositories created before production existed.
    const unmarked = list({}, ["staging", "live"]);
    expect(productionEnvironments(unmarked).map((e) => e.name)).toEqual(["live"]);
  });

  it("can only be true", () => {
    const notTrue = list({
      prod: { production: false as unknown as true },
      dr: { production: true },
    });
    expect(validateEnvironments(notTrue, devopsAccount)).toContainEqual(
      'Environment "prod": production can only be true. Remove it from environments that are not production.',
    );
  });

  it("refuses an unmarked prod that is not last, which would silently stop being production", () => {
    expect(validateEnvironments(list(), devopsAccount)).toEqual([
      'Environment "prod" comes before "dr", and no environment sets production, so "dr" is production (the last environment) and prod is not: it would get no approval of its own, deletion protection or backups. Mark production explicitly: add production: true to prod (and to any other environment that serves real users).',
    ]);
    expect(validateEnvironments(list({}, ["staging", "production", "dr"]), devopsAccount)).toEqual([
      expect.stringMatching(/^Environment "production" comes before "dr"/),
    ]);
    // Last, or marked: nothing to say.
    expect(validateEnvironments(list({}, ["staging", "prod"]), devopsAccount)).toEqual([]);
    expect(
      validateEnvironments(
        list({ dr: { production: true } }, ["staging", "live", "dr"]),
        devopsAccount,
      ),
    ).toEqual([]);
  });

  it("refuses an environment named like production but not marked, when another is", () => {
    expect(
      validateEnvironments(
        list({ staging: { production: true } }, ["staging", "prod"]),
        devopsAccount,
      ),
    ).toEqual([
      'Environment "prod" is named like production but isn\'t marked production, while staging is: prod would get no approval of its own, deletion protection or backups. Mark it with production: true, or rename it.',
    ]);
    expect(validateEnvironments(list({ dr: { production: true } }), devopsAccount)).toEqual([
      expect.stringMatching(/^Environment "prod" is named like production but isn't marked/),
    ]);
    // Both marked: fine.
    expect(
      validateEnvironments(
        list({ prod: { production: true }, dr: { production: true } }),
        devopsAccount,
      ),
    ).toEqual([]);
  });

  it("refuses an unmarked list whose approval was on a production that is no longer last", () => {
    // 0.1.0 wrote staging → live with approvalBefore on live; then dr is appended.
    const renamed = list({ live: { approvalBefore: true } }, ["staging", "live", "dr"]);
    expect(validateEnvironments(renamed, devopsAccount)).toEqual([
      "No environment is marked production, so the last one (dr) would be. live has an approval, which 0.1.0 and 0.2.0 wrote only on production: add production: true to the environment that is production.",
    ]);
    expect(
      validateEnvironments(
        list({ live: { approvalBefore: true, production: true } }, ["staging", "live", "dr"]),
        devopsAccount,
      ),
    ).toEqual([]);
  });

  it("accepts the shapes 0.1.0 and 0.2.0 wrote, unmarked", () => {
    // prod last with approvalBefore.
    expect(
      validateEnvironments(
        list({ prod: { approvalBefore: true } }, ["staging", "prod"]),
        devopsAccount,
      ),
    ).toEqual([]);
    expect(
      validateEnvironments(
        list({ live: { approvalBefore: true } }, ["dev", "qa", "staging", "live"]),
        devopsAccount,
      ),
    ).toEqual([]);
    // A single environment, with or without approvalBefore.
    expect(validateEnvironments(list({}, ["prod"]), devopsAccount)).toEqual([]);
    expect(validateEnvironments(list({}, ["live"]), devopsAccount)).toEqual([]);
    // staging and prod both with approvalBefore.
    expect(
      validateEnvironments(
        list({ staging: { approvalBefore: true }, prod: { approvalBefore: true } }, [
          "staging",
          "prod",
        ]),
        devopsAccount,
      ),
    ).toEqual([]);
  });

  it("gates the pipelines before production wherever it is, and not before the last one", () => {
    const at = (name: string, account: string, extra: Record<string, unknown> = {}) => ({
      name,
      account,
      region: "us-east-1",
      ...extra,
    });
    // prod is production without the change-set role: pipelines stop before it, and so before dr.
    const gated = [
      at("staging", "200000000002"),
      at("prod", "300000000003", { production: true }),
      at("dr", "400000000004"),
    ];
    expect(deployableEnvironments(gated).map((e) => e.name)).toEqual(["staging"]);
    expect(firstNotDeployable(gated)).toMatchObject({
      reason: "account-setup",
      environment: "prod",
    });
    // With the role, dr (not production, no approval) needs none.
    const ready = gated.map((e) => (e.name === "prod" ? { ...e, accountSetupVersion: 1 } : e));
    expect(deployableEnvironments(ready).map((e) => e.name)).toEqual(["staging", "prod", "dr"]);
  });
});
