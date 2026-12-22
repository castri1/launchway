// Settings the release tests start from, shaped like a repository's config, with made-up values.
import type { DevopsAccount, Environment, SecuritySwitches } from "@launchway/config";

const allOff: SecuritySwitches = {
  waf: "off",
  cloudTrail: false,
  guardDuty: false,
  securityHub: false,
  inspector: false,
  orgPolicies: false,
};

/** A devops account with real-looking, made-up values. Tests change what they need. */
export const testDevops: DevopsAccount = {
  account: "100000000001",
  region: "us-east-1",
  budget: { monthlyUsd: 20, email: "aws-devops@acme.io" },
  alertEmail: "aws-devops@acme.io",
  github: { owner: "acme", repo: "launchway", ids: { owner: 1001, repo: 2002 } },
  security: allOff,
};

/** An environment to copy: staging, in its own made-up account. */
export const testEnvironment: Environment = {
  name: "staging",
  account: "200000000002",
  region: "us-east-1",
  cidr: "10.10.0.0/16",
  nat: "none",
  security: allOff,
  projectApis: { attachWaf: false, mapToDomain: false },
  accountSetupVersion: 1,
};
