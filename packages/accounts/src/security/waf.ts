import { platformParameters } from "@launchway/cdk-patterns";
import type { WafMode } from "@launchway/config";
import { ArnFormat, RemovalPolicy } from "aws-cdk-lib";
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";
import { CfnLoggingConfiguration, CfnWebACL } from "aws-cdk-lib/aws-wafv2";
import type { Construct } from "constructs";
import { PlatformStack } from "../platform-stack.ts";
import type { EnvironmentTarget } from "../targets.ts";

/** Requests per IP address in any 5-minute window before WAF blocks it. */
export const RATE_LIMITS: Record<Exclude<WafMode, "off">, number> = {
  standard: 2000,
  strict: 300,
};

/** WAF requires CloudWatch log groups for its logs to start with this prefix. */
export const WAF_LOG_GROUP = "aws-waf-logs-platform-api";

const MANAGED_RULE_GROUPS = [
  "AWSManagedRulesCommonRuleSet",
  "AWSManagedRulesKnownBadInputsRuleSet",
  "AWSManagedRulesAmazonIpReputationList",
] as const;

/**
 * Rules of `AWSManagedRulesCommonRuleSet` that only count, not block, in `standard` mode,
 * because they block ordinary API calls:
 *
 * - `SizeRestrictions_BODY` blocks request bodies over 8 KB, and JSON bodies of REST APIs are
 *   often larger. API Gateway already limits bodies to 10 MB, and the API pattern validates
 *   them against their schemas.
 * - `NoUserAgent_HEADER` blocks requests without a `User-Agent` header, which server-to-server
 *   clients and scripts often leave out. A missing header proves nothing about the caller, and
 *   the APIs require IAM authorization by default.
 *
 * `strict` keeps both blocking. Counted requests still show in the rule's metrics.
 */
export const COUNT_IN_STANDARD = ["SizeRestrictions_BODY", "NoUserAgent_HEADER"] as const;

/**
 * The `waf` module (design.md section 5, "Security controls"): one REGIONAL web ACL for every
 * API in the account. `ProjectApi` attaches itself to it through `/platform/waf/api-acl-arn`
 * once the environment's `projectApis.attachWaf` is on, in a pull request after this stack is
 * deployed.
 *
 * Rules: AWS's managed groups for common attacks, known bad inputs and IP addresses with a bad
 * reputation (no extra charge beyond WAF's own), and a rate limit per IP address, stricter in
 * `strict`. In `standard`, the common rules' body size and missing user agent rules only count
 * (`COUNT_IN_STANDARD`), so normal API calls aren't blocked. Only blocked requests are logged,
 * without the `authorization` and `cookie` headers.
 *
 * The CloudFront-scope web ACL for sites waits until sites exist: it must be created in
 * us-east-1, and CloudFront's flat-rate plans include WAF.
 */
export class WafStack extends PlatformStack {
  readonly webAcl: CfnWebACL;

  constructor(scope: Construct, target: EnvironmentTarget, mode: Exclude<WafMode, "off">) {
    super(scope, { target, part: "waf", description: `WAF for APIs (${mode})` });

    const visibility = (metricName: string) => ({
      cloudWatchMetricsEnabled: true,
      sampledRequestsEnabled: true,
      metricName,
    });
    this.webAcl = new CfnWebACL(this, "ApiAcl", {
      name: "platform-api",
      description: `Shared rules for the REST APIs of the account, mode ${mode}`,
      scope: "REGIONAL",
      defaultAction: { allow: {} },
      visibilityConfig: visibility("platform-api"),
      rules: [
        ...MANAGED_RULE_GROUPS.map((name, index) => ({
          name,
          priority: index,
          overrideAction: { none: {} },
          statement: {
            managedRuleGroupStatement: {
              vendorName: "AWS",
              name,
              ...(mode === "standard" && name === "AWSManagedRulesCommonRuleSet"
                ? {
                    ruleActionOverrides: COUNT_IN_STANDARD.map((rule) => ({
                      name: rule,
                      actionToUse: { count: {} },
                    })),
                  }
                : {}),
            },
          },
          visibilityConfig: visibility(name),
        })),
        {
          name: "RateLimitPerIp",
          priority: MANAGED_RULE_GROUPS.length,
          action: { block: {} },
          statement: {
            rateBasedStatement: {
              limit: RATE_LIMITS[mode],
              evaluationWindowSec: 300,
              aggregateKeyType: "IP",
            },
          },
          visibilityConfig: visibility("RateLimitPerIp"),
        },
      ],
    });

    const logs = new LogGroup(this, "BlockedRequests", {
      logGroupName: WAF_LOG_GROUP,
      retention: RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    new CfnLoggingConfiguration(this, "Logging", {
      resourceArn: this.webAcl.attrArn,
      // WAF wants the log group ARN without the `:*` suffix that LogGroup.logGroupArn has.
      logDestinationConfigs: [
        this.formatArn({
          service: "logs",
          resource: "log-group",
          resourceName: logs.logGroupName,
          arnFormat: ArnFormat.COLON_RESOURCE_NAME,
        }),
      ],
      redactedFields: [
        { singleHeader: { Name: "authorization" } },
        { singleHeader: { Name: "cookie" } },
      ],
      loggingFilter: {
        DefaultBehavior: "DROP",
        Filters: [
          {
            Behavior: "KEEP",
            Requirement: "MEETS_ANY",
            Conditions: [{ ActionCondition: { Action: "BLOCK" } }],
          },
        ],
      },
    });

    this.publish(
      "ApiAclArnParameter",
      platformParameters.wafApiAclArn,
      this.webAcl.attrArn,
      "ARN of the account's WAF web ACL for REST APIs.",
    );
  }
}
