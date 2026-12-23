/**
 * A new repository's `platform/config/environments.ts`, rendered from the answers
 * (`configFromAnswers()`) as readable TypeScript, with an explanation next to each setting, and
 * the test that pins its values. The preset's snapshot (templates.test.ts) shows every change
 * to what it writes.
 */
import {
  deployableEnvironments,
  isPlaceholderAccountId,
  isProduction,
  type LaunchwayConfig,
  needsApproval,
  type SecuritySwitches,
} from "@launchway/config";

const str = (value: string) => JSON.stringify(value);
/** An array literal as Biome writes it: `["a", "b"]`. */
const list = (values: readonly (string | boolean)[]) =>
  `[${values.map((value) => JSON.stringify(value)).join(", ")}]`;

function camel(name: string): string {
  return name.replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}

/** The variable holding an account's email: `devopsEmail`, `stagingEmail`… */
export function emailVariable(account: string): string {
  return `${camel(account)}Email`;
}

function security(switches: SecuritySwitches, indent: string): string {
  const inner = `${indent}  `;
  return [
    "{",
    `${inner}waf: ${str(switches.waf)},`,
    `${inner}cloudTrail: ${switches.cloudTrail},`,
    `${inner}guardDuty: ${switches.guardDuty},`,
    `${inner}securityHub: ${switches.securityHub},`,
    `${inner}inspector: ${switches.inspector},`,
    `${inner}orgPolicies: ${switches.orgPolicies},`,
    `${indent}}`,
  ].join("\n");
}

function placeholderNote(indent: string, name: string): string[] {
  return [
    `${indent}// A placeholder: put the account's real 12-digit ID here once the account exists. Until`,
    `${indent}// then the pipelines stop before ${name === "devops" ? "they start" : name}, and \`pnpm account:*\` refuses it.`,
  ];
}

/** platform/config/environments.ts for these answers. */
export function renderEnvironments(config: LaunchwayConfig): string {
  const { devops, environments, pipelines } = config;
  const lines: string[] = [
    `// The only list of AWS accounts and stages in this repository (design.md section 5,`,
    `// "Environments"). Every pipeline, the account setup and every project stack follow it, through`,
    "// `config` in index.ts. The types and the checks are in @launchway/config.",
    "//",
    "// Changing a NAT mode or a security switch adds a fixed monthly cost: it needs the platform",
    `// owners' approval (AGENTS.md, hard rule 2; design.md section 5, "What costs money").`,
    "import type {",
    "  DevopsAccount,",
    "  EnvironmentConfig,",
    "  PipelinesConfig,",
    "  SecuritySwitches,",
    `} from "@launchway/config";`,
    "",
    "// Each account's alerts and budget warnings go to a shared mailbox for that account. Never a",
    "// person's own address: alerts must reach whoever is on duty.",
    `const ${emailVariable("devops")} = ${str(devops.alertEmail)};`,
    ...environments.map((env) => `const ${emailVariable(env.name)} = ${str(env.alertEmail)};`),
    "",
    "/** The account that holds every pipeline. It is not an environment: nothing of a project runs there. */",
    "export const devops: DevopsAccount = {",
    ...(isPlaceholderAccountId(devops.account) ? placeholderNote("  ", "devops") : []),
    `  account: ${str(devops.account)},`,
    `  region: ${str(devops.region)},`,
    `  budget: { monthlyUsd: ${devops.budget.monthlyUsd}, email: ${emailVariable("devops")} },`,
    `  alertEmail: ${emailVariable("devops")},`,
    "  // The GitHub owner (organization or user) and repository of this code.",
    ...(devops.github.ids === undefined
      ? [
          "  // If GitHub signs this repository's OIDC tokens with its immutable subject, add",
          "  // `ids: { owner: <owner id>, repo: <repo id> }` (see `GitHubRepository` in @launchway/config).",
          `  github: { owner: ${str(devops.github.owner)}, repo: ${str(devops.github.repo)} },`,
        ]
      : [
          "  // This repository's OIDC tokens use GitHub's immutable subject, with these IDs.",
          `  github: { owner: ${str(devops.github.owner)}, repo: ${str(devops.github.repo)}, ids: { owner: ${devops.github.ids.owner}, repo: ${devops.github.ids.repo} } },`,
        ]),
    `  security: ${security(devops.security, "  ")},`,
    "};",
    "",
    "/**",
    " * Every pipeline's settings. Changing the default compute changes what every pipeline step costs:",
    ' * see docs/launchway/pipelines.md, "Compute", and docs/launchway/decisions/0003-build-compute.md.',
    " */",
    "export const pipelines: PipelinesConfig = {",
    `  compute: { build: ${str(pipelines.compute.build)}, deploy: ${str(pipelines.compute.deploy)} },`,
    "};",
    "",
    `const allOff: SecuritySwitches = ${security(environments[0]?.security ?? devops.security, "")};`,
    "",
    "/**",
    " * The environments in deployment order. A change reaches them one after another. `production`",
    " * marks the environments that serve real users: they always get an approval before they deploy,",
    " * and their resources get deletion protection and backups. `approvalBefore` adds an approval",
    " * before any other environment.",
    " */",
    "export const environments: readonly EnvironmentConfig[] = [",
  ];
  const offJson = JSON.stringify(environments[0]?.security);
  for (const env of environments) {
    const email = emailVariable(env.name);
    lines.push(
      "  {",
      `    name: ${str(env.name)},`,
      ...(isPlaceholderAccountId(env.account) ? placeholderNote("    ", env.name) : []),
      `    account: ${str(env.account)},`,
      `    region: ${str(env.region)},`,
      `    cidr: ${str(env.cidr)},`,
      `    nat: ${str(env.nat)},`,
      `    security: ${JSON.stringify(env.security) === offJson ? "allOff" : security(env.security, "    ")},`,
      `    projectApis: { attachWaf: ${env.projectApis?.attachWaf ?? false}, mapToDomain: ${env.projectApis?.mapToDomain ?? false} },`,
      ...(env.production === true ? ["    production: true,"] : []),
      ...(env.approvalBefore === true ? ["    approvalBefore: true,"] : []),
      `    budget: { monthlyUsd: ${env.budget.monthlyUsd}, email: ${email} },`,
      `    alertEmail: ${email},`,
      "    // accountSetupVersion: once a person has deployed the account setup here",
      `    // (\`pnpm account:deploy ${env.name}\`), set it to 1 in a pull request. Until then the pipelines`,
      "    // stop before this environment if it needs an approval (docs/launchway/accounts.md,",
      '    // "The change-set role").',
      `    events: { retentionDays: ${env.events.retentionDays} },`,
      "  },",
    );
  }
  lines.push("];", "");
  return lines.join("\n");
}

/** platform/config/environments.test.ts: pins the address plan and the accounts. */
export function renderEnvironmentsTest(config: LaunchwayConfig): string {
  const { devops, environments } = config;
  const names = environments.map((env) => env.name);
  const roles = environments.map(
    (env) =>
      `      [${str(env.name)}, ${isProduction(env, environments)}, ${needsApproval(env, environments)}],`,
  );
  const deployable = deployableEnvironments(environments).map((env) => env.name);
  const rows = (pairs: [string, string][]) =>
    pairs.map(([a, b]) => `      [${str(a)}, ${str(b)}],`).join("\n");
  return `// This repository's values: the checks themselves are tested in @launchway/config.
import { describe, expect, it } from "vitest";
import {
  config,
  deployableEnvironments,
  devops,
  environments,
  isPlaceholderAccountId,
  isProduction,
  needsApproval,
  pipelines,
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

describe("the repository's environments", () => {
  it("are ${names.join(", then ")}, with NAT and every security module off", () => {
    expect(environments.map((e) => e.name)).toEqual(${list(names)});
    for (const e of environments) {
      expect(e.nat).toBe("none");
      expect(e.security).toEqual(off);
    }
  });

  it("pass validation, including the account setup settings", () => {
    expect(validateEnvironments(environments, devops)).toEqual([]);
    expect(validateAccountSetup(environments, devops)).toEqual([]);
    expect(validateDevops(devops)).toEqual([]);
  });

  // Changing an address range replaces the environment's network: never do it once deployed.
  it("keep their address plan: one /16 each, without overlap", () => {
    expect(environments.map((e) => [e.name, e.cidr])).toEqual([
${rows(environments.map((env) => [env.name, env.cidr]))}
    ]);
  });

  it("keep events for the included 24 hours and set no DNS domain yet", () => {
    for (const e of environments) {
      expect(e.events.retentionDays).toBe(1);
      expect(e.dnsDomain).toBeUndefined();
    }
  });

  // Production always needs an approval before it deploys; approvalBefore adds one elsewhere.
  it("mark production, and the environments that need an approval before they deploy", () => {
    const marks = environments.map((e) => [
      e.name,
      isProduction(e, environments),
      needsApproval(e, environments),
    ]);
    expect(marks).toEqual([
${roles.join("\n")}
    ]);
  });

  // Pipelines stop before the first account that is still a placeholder, and before an
  // environment that needs an approval until its accountSetupVersion is 1. Update this list when
  // you fill in an account or raise accountSetupVersion.
  it("reach the pipelines: ${deployable.length > 0 ? deployable.join(", then ") : "none yet"}", () => {
    expect(deployableEnvironments(environments).map((e) => e.name)).toEqual(${list(deployable)});
  });
});

describe("the repository's accounts", () => {
  it("are the ones this repository was created with", () => {
    expect(devops.account).toBe(${str(devops.account)});
    expect(environments.map((e) => [e.name, e.account])).toEqual([
${rows(environments.map((env) => [env.name, env.account]))}
    ]);
  });

  // A placeholder (111111111111, 222222222222, 333333333333) is replaced once the account exists.
  it("mark the accounts still to be filled in", () => {
    expect(isPlaceholderAccountId(devops.account)).toBe(${isPlaceholderAccountId(devops.account)});
    expect(environments.map((e) => isPlaceholderAccountId(e.account))).toEqual(${list(
      environments.map((env) => isPlaceholderAccountId(env.account)),
    )});
  });
});

describe("the repository's pipelines", () => {
  it("build on EC2 ARM small and deploy on the smallest MicroVM by default", () => {
    expect(pipelines.compute).toEqual({ build: "arm-small", deploy: "microvm-512mb" });
    expect(validatePipelines(pipelines)).toEqual([]);
  });
});

describe("config", () => {
  it("holds the values of environments.ts, checked by defineConfig", () => {
    expect(config).toEqual({ devops, environments, pipelines });
  });
});
`;
}
