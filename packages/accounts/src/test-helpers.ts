import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DevopsAccount, EnvironmentConfig, SecuritySwitches } from "@launchway/config";
import { App } from "aws-cdk-lib";
import { type AccountsAppConfig, type AccountsAppProps, accountsApp } from "./app.ts";

export const allOff: SecuritySwitches = {
  waf: "off",
  cloudTrail: false,
  guardDuty: false,
  securityHub: false,
  inspector: false,
  orgPolicies: false,
};

/**
 * The devops account of the tests: shaped like a repository's real one (no placeholder value,
 * so nothing is skipped), with made-up IDs and addresses.
 */
export const devops: DevopsAccount = {
  account: "100000000001",
  region: "us-east-1",
  budget: { monthlyUsd: 20, email: "aws-devops@acme.io" },
  alertEmail: "aws-devops@acme.io",
  github: { owner: "acme", repo: "launchway", ids: { owner: 1001, repo: 2002 } },
  security: allOff,
};

/** Staging then prod, as a repository starts: NAT and every security module off, no domain. */
export const environments: readonly EnvironmentConfig[] = [
  {
    name: "staging",
    account: "200000000002",
    region: "us-east-1",
    cidr: "10.10.0.0/16",
    nat: "none",
    security: allOff,
    projectApis: { attachWaf: false, mapToDomain: false },
    budget: { monthlyUsd: 50, email: "aws-staging@acme.io" },
    alertEmail: "aws-staging@acme.io",
    accountSetupVersion: 1,
    events: { retentionDays: 1 },
  },
  {
    name: "prod",
    account: "300000000003",
    region: "us-east-1",
    cidr: "10.20.0.0/16",
    nat: "none",
    security: allOff,
    projectApis: { attachWaf: false, mapToDomain: false },
    approvalBefore: true,
    budget: { monthlyUsd: 50, email: "aws-prod@acme.io" },
    alertEmail: "aws-prod@acme.io",
    accountSetupVersion: 1,
    events: { retentionDays: 1 },
  },
];

/** What a test may change: the app's props, and each part of the config on its own. */
export type SynthOptions = Omit<AccountsAppProps, "app" | "config"> & Partial<AccountsAppConfig>;

/** One synthesized template: its parsed JSON and the exact text CDK wrote. */
export interface Synthesized {
  readonly template: Template;
  readonly text: string;
}

export interface Template {
  readonly Resources: Record<string, { Type: string; Properties?: Record<string, unknown> }>;
  readonly [key: string]: unknown;
}

/**
 * Synthesizes the account setup, with cdk-nag and the Launchway checks, into a temporary folder,
 * and returns every template by CDK stack ID (`platform-<part>-<account>`). Throws if a check
 * fails, as `pnpm synth` would. The config is `devops` and `environments` above, unless a test
 * gives its own.
 */
export function synth(options: SynthOptions = {}): Map<string, Synthesized> {
  const outdir = mkdtempSync(path.join(tmpdir(), "platform-accounts-"));
  try {
    const app = new App({ outdir });
    const { devops: devopsAccount = devops, environments: list = environments, ...props } = options;
    accountsApp({ ...props, config: { devops: devopsAccount, environments: list }, app });
    const assembly = app.synth();
    return new Map(
      assembly.stacks.map((s) => {
        const text = readFileSync(s.templateFullPath, "utf8");
        return [s.id, { template: JSON.parse(text) as Template, text }];
      }),
    );
  } finally {
    rmSync(outdir, { recursive: true, force: true });
  }
}

/** The test environments with some settings changed for one of them. */
export function withEnvironment(
  name: string,
  change: Partial<EnvironmentConfig>,
): EnvironmentConfig[] {
  return environments.map((e) => (e.name === name ? { ...e, ...change } : e));
}

/** The test devops account with some settings changed. */
export function withDevops(change: Partial<DevopsAccount>): DevopsAccount {
  return { ...devops, ...change };
}

/** The resources of a template with a given type. */
export function resourcesOfType(
  template: Template,
  type: string,
): [string, { Type: string; Properties?: Record<string, unknown> }][] {
  return Object.entries(template.Resources).filter(([, r]) => r.Type === type);
}
