/**
 * What a Launchway repository's accounts cost (design.md section 5, "What costs money"), as data:
 * the fixed monthly cost of every cost switch in the config, and the items billed only by usage.
 * `create-launchway` prints them before it creates anything; the account setup and the
 * generators can use the same figures.
 *
 * Source: design.md section 5 ("What costs money", "Controlling the NAT cost", "Security
 * controls"), whose figures were checked in December 2026 for us-east-1, and the AWS pricing
 * page given with each item. They are estimates and will change: always show them as such, with
 * the link.
 */
import type { EnvironmentConfig, LaunchwayConfig, SecuritySwitches } from "./types.ts";

export const COSTS_AS_OF = "December 2026";
export const COSTS_REGION = "us-east-1";

/** Where every cost switch lives, and who must approve turning one on (AGENTS.md, hard rule 2). */
export const COST_SWITCHES_FILE = "platform/config/environments.ts";

export type FixedCostId =
  | "nat-single"
  | "nat-regional"
  | "waf"
  | "cloudtrail"
  | "guardduty"
  | "securityhub"
  | "inspector"
  | "hosted-zone"
  | "kms-key"
  | "alarms"
  | "event-retention";

/** Something with a monthly cost from the moment it is switched on, whatever the traffic. */
export interface FixedCost {
  readonly id: FixedCostId;
  readonly label: string;
  /** The switch in `platform/config/environments.ts` (or the option) that turns it on. */
  readonly switch: string;
  /**
   * The estimated US dollars a month for one `unit`, when one figure says it; undefined when it
   * depends on usage or size (then `estimate` says how it is billed).
   */
  readonly monthlyUsd?: number;
  /** What one `monthlyUsd` is for, such as `an environment` or `a protected API`. */
  readonly unit: string;
  /** The estimate in words, as printed. */
  readonly estimate: string;
  readonly source: string;
}

export const FIXED_COSTS: Readonly<Record<FixedCostId, FixedCost>> = {
  "nat-single": {
    id: "nat-single",
    label: "NAT, single",
    switch: 'environments[].nat = "single"',
    // $0.045 an hour for one NAT gateway, plus $0.005 an hour for its public IPv4 address.
    monthlyUsd: 36.65,
    unit: "an environment",
    estimate:
      "about $33 for the NAT gateway + about $3.65 for its public IPv4 address; data processed is extra",
    source: "https://aws.amazon.com/vpc/pricing/",
  },
  "nat-regional": {
    id: "nat-regional",
    label: "NAT, regional",
    switch: 'environments[].nat = "regional"',
    // Three active zones: 3 × $33 for the NAT, 3 × $3.65 for the public IPv4 addresses.
    monthlyUsd: 110,
    unit: "an environment",
    estimate:
      "about $99 with three zones + about $11 for three public IPv4 addresses; data processed is extra",
    source: "https://aws.amazon.com/vpc/pricing/",
  },
  waf: {
    id: "waf",
    label: "WAF on APIs",
    switch: 'security.waf = "standard" or "strict", then projectApis.attachWaf',
    monthlyUsd: 7.3,
    unit: "a protected API",
    estimate:
      "about $7.30 a month for each protected API (from February 1, 2027), plus $0.60 per million requests; on sites it is included in CloudFront's flat-rate plans",
    source: "https://aws.amazon.com/waf/pricing/",
  },
  cloudtrail: {
    id: "cloudtrail",
    label: "CloudTrail trail",
    switch: "security.cloudTrail = true",
    unit: "an account",
    estimate:
      "the first copy of management events is free; the trail pays for S3 storage, and data events if logged",
    source: "https://aws.amazon.com/cloudtrail/pricing/",
  },
  guardduty: {
    id: "guardduty",
    label: "GuardDuty",
    switch: "security.guardDuty = true",
    unit: "an account",
    estimate: "roughly tens of dollars a month for a small account, by usage; free trial",
    source: "https://aws.amazon.com/guardduty/pricing/",
  },
  securityhub: {
    id: "securityhub",
    label: "Security Hub (with AWS Config)",
    switch: "security.securityHub = true",
    unit: "an account",
    estimate: "roughly tens of dollars a month for a small account, by checks run; free trial",
    source: "https://aws.amazon.com/security-hub/pricing/",
  },
  inspector: {
    id: "inspector",
    label: "Inspector",
    switch: "security.inspector = true",
    unit: "an account",
    estimate:
      "roughly tens of dollars a month for a small account, by functions and images scanned; free trial",
    source: "https://aws.amazon.com/inspector/pricing/",
  },
  "hosted-zone": {
    id: "hosted-zone",
    label: "DNS hosted zone",
    switch: "environments[].dnsDomain and hostedZoneId (the zone is created by a person)",
    monthlyUsd: 0.5,
    unit: "a hosted zone",
    estimate: "$0.50 a month per hosted zone; certificates are free",
    source: "https://aws.amazon.com/route53/pricing/",
  },
  "kms-key": {
    id: "kms-key",
    label: "Customer-managed KMS key",
    switch: "a pattern's customer-managed key option (default: AWS-managed keys, free)",
    monthlyUsd: 1,
    unit: "a key",
    estimate: "$1 a month per key, plus requests",
    source: "https://aws.amazon.com/kms/pricing/",
  },
  alarms: {
    id: "alarms",
    label: "CloudWatch alarms beyond the first 10",
    switch: "the patterns' alarms (a project can turn them off)",
    monthlyUsd: 0.1,
    unit: "an alarm after the first 10 in an account",
    estimate: "$0.10 a month per alarm after the first 10 free",
    source: "https://aws.amazon.com/cloudwatch/pricing/",
  },
  "event-retention": {
    id: "event-retention",
    label: "Event retention past 1 day",
    switch: "environments[].events.retentionDays > 1",
    unit: "an environment",
    estimate: "the first 24 hours are included; keeping events longer adds storage by size",
    source: "https://aws.amazon.com/eventbridge/pricing/",
  },
};

/** Which accounts a usage-based item is billed in. */
export type CostScope = "devops" | "environment" | "every account";

/** Something billed only by what is used: no cost while nothing runs. */
export interface UsageCost {
  readonly label: string;
  readonly scope: CostScope;
  readonly estimate: string;
  readonly source: string;
}

export const USAGE_COSTS: readonly UsageCost[] = [
  {
    label: "Pipelines (CodePipeline)",
    scope: "devops",
    estimate: "about $0.002 per action-minute, 100 free minutes a month",
    source: "https://aws.amazon.com/codepipeline/pricing/",
  },
  {
    label: "Pipeline steps (CodeBuild)",
    scope: "devops",
    estimate:
      "ARM small $0.0034 a minute with 100 free minutes a month; Lambda MicroVM by the second, no free tier; artifacts in S3",
    source: "https://aws.amazon.com/codebuild/pricing/",
  },
  {
    label: "Lambda",
    scope: "environment",
    estimate: "per request and per GB-second; a monthly free tier",
    source: "https://aws.amazon.com/lambda/pricing/",
  },
  {
    label: "API Gateway (REST APIs)",
    scope: "environment",
    estimate: "per million requests",
    source: "https://aws.amazon.com/api-gateway/pricing/",
  },
  {
    label: "CloudFront and S3 (sites, frontends)",
    scope: "environment",
    estimate:
      "CloudFront's free flat-rate plan covers up to 1 million requests a month; S3 per GB stored",
    source: "https://aws.amazon.com/cloudfront/pricing/",
  },
  {
    label: "EventBridge (shared event bus)",
    scope: "environment",
    estimate: "per million events published; 24 hours of retention included",
    source: "https://aws.amazon.com/eventbridge/pricing/",
  },
  {
    label: "CloudWatch Logs",
    scope: "every account",
    estimate: "per GB ingested and stored; retention is limited by default",
    source: "https://aws.amazon.com/cloudwatch/pricing/",
  },
  {
    label: "Feature flags (AppConfig)",
    scope: "environment",
    estimate: "$0.0000002 per request and $0.0008 per configuration received",
    source: "https://aws.amazon.com/systems-manager/pricing/",
  },
  {
    label: "Secrets Manager",
    scope: "environment",
    estimate: "$0.40 a month per secret, when a database is added",
    source: "https://aws.amazon.com/secrets-manager/pricing/",
  },
];

/** Always on and free: listed so the summary shows what the account setup creates at no cost. */
export const FREE_ITEMS: readonly string[] = [
  "security baseline (public access blocks, default disk encryption, external-access analyzer)",
  "budget alert (the first two budgets per account are free)",
  "VPC, subnets, S3 and DynamoDB gateway endpoints (environments only)",
];

/** One fixed-cost item switched on in an account. */
export interface FixedCostLine {
  readonly cost: FixedCost;
  /** How many units, when the config says (such as 1 for a NAT); undefined when it depends on use. */
  readonly count?: number;
  /** `monthlyUsd × count`, when both are known. */
  readonly monthlyUsd?: number;
}

export interface AccountCosts {
  /** `devops` or an environment name. */
  readonly name: string;
  readonly account: string;
  /** The fixed-cost items switched on; empty when everything paid is off. */
  readonly fixed: readonly FixedCostLine[];
  /** The sum of the fixed items with a known figure. */
  readonly fixedMonthlyUsd: number;
  /** Whether some fixed item has no single figure (so the total is a lower bound). */
  readonly fixedHasUnknown: boolean;
  readonly usage: readonly UsageCost[];
}

function line(id: FixedCostId, count?: number): FixedCostLine {
  const cost = FIXED_COSTS[id];
  return {
    cost,
    ...(count === undefined ? {} : { count }),
    ...(count === undefined || cost.monthlyUsd === undefined
      ? {}
      : { monthlyUsd: Math.round(cost.monthlyUsd * count * 100) / 100 }),
  };
}

function securityLines(security: SecuritySwitches): FixedCostLine[] {
  const lines: FixedCostLine[] = [];
  // The number of protected APIs is not in the config: it grows with the projects.
  if (security.waf !== "off") lines.push(line("waf"));
  if (security.cloudTrail) lines.push(line("cloudtrail"));
  if (security.guardDuty) lines.push(line("guardduty"));
  if (security.securityHub) lines.push(line("securityhub"));
  if (security.inspector) lines.push(line("inspector"));
  return lines;
}

function environmentLines(env: EnvironmentConfig): FixedCostLine[] {
  const lines: FixedCostLine[] = [];
  if (env.nat === "single") lines.push(line("nat-single", 1));
  if (env.nat === "regional") lines.push(line("nat-regional", 1));
  lines.push(...securityLines(env.security));
  if (env.hostedZoneId !== undefined) lines.push(line("hosted-zone", 1));
  if (env.events.retentionDays > 1) lines.push(line("event-retention"));
  return lines;
}

function account(
  name: string,
  accountId: string,
  fixed: FixedCostLine[],
  scope: "devops" | "environment",
): AccountCosts {
  return {
    name,
    account: accountId,
    fixed,
    fixedMonthlyUsd:
      Math.round(fixed.reduce((sum, item) => sum + (item.monthlyUsd ?? 0), 0) * 100) / 100,
    fixedHasUnknown: fixed.some((item) => item.monthlyUsd === undefined),
    usage: USAGE_COSTS.filter((item) => item.scope === scope || item.scope === "every account"),
  };
}

/**
 * The costs of each account of a config, devops first: the fixed-cost switches that are on (with
 * their estimate) and the usage-based items billed there. With everything paid off, as
 * `configFromAnswers()` writes it, every account's fixed cost is $0.
 */
export function accountCosts(config: LaunchwayConfig): AccountCosts[] {
  return [
    account("devops", config.devops.account, securityLines(config.devops.security), "devops"),
    ...config.environments.map((env) =>
      account(env.name, env.account, environmentLines(env), "environment"),
    ),
  ];
}
