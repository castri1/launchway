import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DevopsAccount, Environment, PipelinesConfig } from "@launchway/config";
import type { DeployUnit } from "@launchway/platform-shared";
import { App } from "aws-cdk-lib";
import { type PipelinesAppProps, pipelinesApp } from "./app.ts";

export interface Resource {
  readonly Type: string;
  readonly Properties?: Record<string, unknown>;
  readonly DependsOn?: string[];
}

export interface Template {
  readonly Parameters?: Record<string, { Type: string; Default?: string }>;
  readonly Resources: Record<string, Resource>;
}

export interface Synthesized {
  /** Templates by stack name. */
  readonly templates: Map<string, Template>;
  /** Stack dependencies from the cloud assembly manifest, by stack name. */
  readonly dependencies: Map<string, string[]>;
}

export const devops: DevopsAccount = {
  account: "111111111111",
  region: "us-east-1",
  budget: { monthlyUsd: 20, email: "billing@example.com" },
  alertEmail: "alerts@example.com",
  github: { owner: "acme", repo: "launchway" },
  security: {
    waf: "off",
    cloudTrail: false,
    guardDuty: false,
    securityHub: false,
    inspector: false,
    orgPolicies: false,
  },
};

const security = devops.security;

/** The default compute of every pipeline step, as a repository sets it. */
export const pipelines: PipelinesConfig = {
  compute: { build: "arm-small", deploy: "microvm-512mb" },
};

/**
 * Three environments: dev, staging (with `approvalBefore`) and prod (production). The two that
 * need approval have the change-set role (account setup version 1).
 */
export const threeEnvironments: Environment[] = [
  {
    name: "dev",
    account: "200000000002",
    region: "us-east-1",
    cidr: "10.10.0.0/16",
    nat: "none",
    security,
  },
  {
    name: "staging",
    account: "300000000003",
    region: "eu-west-1",
    cidr: "10.20.0.0/16",
    nat: "none",
    security,
    approvalBefore: true,
    accountSetupVersion: 1,
  },
  {
    name: "prod",
    account: "444444444444",
    region: "us-east-1",
    cidr: "10.30.0.0/16",
    nat: "none",
    security,
    // Marked: with staging's approvalBefore and none on prod, the config check would refuse an
    // unmarked list (0.1.0 and 0.2.0 wrote approvalBefore only on production).
    production: true,
    accountSetupVersion: 1,
  },
];

export const units: DeployUnit[] = [
  {
    name: "invoice-worker-infra",
    root: "domains/orders/projects/invoice-worker/infra",
    kind: "project",
    domain: "orders",
  },
  { name: "orders-infra", root: "domains/orders/infra", kind: "domain-infra", domain: "orders" },
  { name: "platform-pipelines", root: "platform/pipelines", kind: "pipelines" },
];

/** What a test may change: the app's props, and each part of the config on its own. */
export type SynthOptions = Partial<Omit<PipelinesAppProps, "config">> &
  Partial<PipelinesAppProps["config"]>;

/**
 * Synthesizes the pipelines app, with cdk-nag and the Launchway checks, into a temporary folder.
 * Throws if a check fails, as `pnpm synth` would. The config is `devops`, `threeEnvironments`
 * and `pipelines` above, unless a test gives its own part.
 */
export function synth(options: SynthOptions = {}): Synthesized {
  const outdir = mkdtempSync(path.join(tmpdir(), "platform-pipelines-"));
  try {
    const app = new App({ outdir });
    const {
      devops: devopsAccount = devops,
      environments = threeEnvironments,
      pipelines: settings = pipelines,
      ...props
    } = options;
    pipelinesApp({
      repoRoot: "/nonexistent",
      units,
      ...props,
      config: { devops: devopsAccount, environments, pipelines: settings },
      app,
    });
    const assembly = app.synth();
    return {
      templates: new Map(
        assembly.stacks.map((s) => [
          s.stackName,
          JSON.parse(readFileSync(s.templateFullPath, "utf8")) as Template,
        ]),
      ),
      dependencies: new Map(
        assembly.stacks.map((s) => [
          s.stackName,
          s.dependencies.map((d) => d.id).filter((id) => !id.endsWith(".assets")),
        ]),
      ),
    };
  } finally {
    rmSync(outdir, { recursive: true, force: true });
  }
}

/** The resources of one type in a template, by logical ID. */
export function resources(template: Template, type: string): [string, Resource][] {
  return Object.entries(template.Resources).filter(([, r]) => r.Type === type);
}

/** The only resource of a type in a template. */
export function only(template: Template, type: string): Resource {
  const found = resources(template, type);
  if (found.length !== 1) throw new Error(`expected one ${type}, found ${found.length}`);
  return (found[0] as [string, Resource])[1];
}

export interface Statement {
  readonly Sid?: string;
  readonly Effect: string;
  readonly Action: string | string[];
  readonly Resource: unknown;
}

/** The statements of the IAM policies attached to a role, by the role's logical ID. */
export function roleStatements(template: Template, roleId: string): Statement[] {
  return resources(template, "AWS::IAM::Policy")
    .filter(([, p]) =>
      ((p.Properties?.Roles as { Ref: string }[] | undefined) ?? []).some((r) => r.Ref === roleId),
    )
    .flatMap(
      ([, p]) =>
        (p.Properties?.PolicyDocument as { Statement: Statement[] } | undefined)?.Statement ?? [],
    );
}

export function actionsOf(statement: Statement): string[] {
  return Array.isArray(statement.Action) ? statement.Action : [statement.Action];
}
