import type { Environment } from "@launchway/config";
import { App } from "aws-cdk-lib";
import { type LaunchwayAppProps, launchwayApp, type ProjectStack } from "./app.ts";

const off = {
  waf: "off",
  cloudTrail: false,
  guardDuty: false,
  securityHub: false,
  inspector: false,
  orgPolicies: false,
} as const;

/** Staging: no WAF, no DNS domain, two allowed origins. Prod: WAF and a DNS domain, both used by project APIs. */
export const testEnvironments: readonly Environment[] = [
  {
    name: "staging",
    account: "222222222222",
    region: "us-east-1",
    cidr: "10.10.0.0/16",
    nat: "none",
    security: off,
    allowedOrigins: ["https://backoffice.example.com", "https://partners.example.com"],
  },
  {
    name: "prod",
    account: "333333333333",
    region: "us-east-1",
    cidr: "10.20.0.0/16",
    nat: "none",
    security: { ...off, waf: "standard" },
    approvalBefore: true,
    dnsDomain: "api.example.com",
    projectApis: { attachWaf: true, mapToDomain: true },
  },
];

/** A test app for domain `orders`, project `orders-api`; bundling is skipped unless asked for. */
export function testApp(
  build: (stack: ProjectStack) => void,
  options: { bundle?: boolean; only?: string } & Partial<LaunchwayAppProps> = {},
) {
  const { bundle, ...rest } = options;
  const app = new App({
    context: bundle ? {} : { "aws:cdk:bundling-stacks": [] },
  });
  return launchwayApp({
    domain: "orders",
    project: "orders-api",
    config: { environments: testEnvironments },
    app,
    build,
    ...rest,
  });
}

/** One stack, by environment name. */
export function testStack(
  build: (stack: ProjectStack) => void,
  env = "staging",
  options: { bundle?: boolean } = {},
): ProjectStack {
  const { stacks } = testApp(build, { ...options, only: env });
  const stack = stacks[0];
  if (!stack) throw new Error("no stack");
  return stack;
}
