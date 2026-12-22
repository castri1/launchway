/**
 * SSM Parameter Store names that the account setup (`platform/accounts/`) publishes and the
 * patterns read during deployment. All are plain `String` parameters; lists are
 * comma-separated. Reading them this way needs no lookup at synth time, so one build works in
 * every environment.
 */
export const platformParameters = {
  /** The VPC ID, such as `vpc-0123456789abcdef0`. */
  vpcId: "/platform/network/vpc-id",
  /** The private subnet IDs, one per Availability Zone, comma-separated, in the same order as `availabilityZones`. */
  privateSubnetIds: "/platform/network/private-subnet-ids",
  /** The Availability Zones the VPC uses, comma-separated, such as `us-east-1a,us-east-1b,us-east-1c`. */
  availabilityZones: "/platform/network/availability-zones",
  /** The ARN of the shared `platform` event bus (EventBridge enhanced custom event bus). */
  eventBusArn: "/platform/events/bus-arn",
  /** The account's API custom domain name, such as `api.example.com`. Only read when the environment turns on `projectApis.mapToDomain`. */
  apiDomainName: "/platform/api/domain-name",
  /** The ARN of the account's WAF web ACL for APIs. Only read when the environment turns on `projectApis.attachWaf`. */
  wafApiAclArn: "/platform/waf/api-acl-arn",
  /** The ARN of the account's SNS topic for alarms. Every alarm the patterns create notifies it. */
  alertsTopicArn: "/platform/alerts/topic-arn",
} as const;

/** Availability Zones in every VPC (design.md section 5, "Network"). The subnet parameters hold this many IDs. */
export const PLATFORM_AZ_COUNT = 3;

/**
 * SSM Parameter Store names that a domain's own infrastructure (`domains/<domain>/infra`)
 * publishes and its projects read during deployment. Plain `String` parameters, like
 * `platformParameters`.
 */
export function domainParameters(domain: string) {
  return {
    /** The ID of the domain's AppConfig application (feature flags, `DomainFlags`). */
    flagsApplicationId: `/domains/${domain}/flags/application-id`,
    /** The ID of the AppConfig environment of this account's environment, such as `staging`. */
    flagsEnvironmentId: `/domains/${domain}/flags/environment-id`,
    /** The ID of the `feature-flags` configuration profile. */
    flagsProfileId: `/domains/${domain}/flags/profile-id`,
  } as const;
}
