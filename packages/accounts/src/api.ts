import { platformParameters, suppress } from "@launchway/cdk-patterns";
import { RemovalPolicy } from "aws-cdk-lib";
import { CfnAccount, DomainName, EndpointType, SecurityPolicy } from "aws-cdk-lib/aws-apigateway";
import { Certificate, CertificateValidation } from "aws-cdk-lib/aws-certificatemanager";
import { ManagedPolicy, Role, ServicePrincipal } from "aws-cdk-lib/aws-iam";
import { ARecord, HostedZone, RecordTarget } from "aws-cdk-lib/aws-route53";
import { ApiGatewayDomain } from "aws-cdk-lib/aws-route53-targets";
import type { Construct } from "constructs";
import { PlatformStack } from "./platform-stack.ts";
import type { EnvironmentTarget } from "./targets.ts";

/** The account's public API address for a DNS domain: `api.<dnsDomain>`. */
export function apiDomainName(dnsDomain: string): string {
  return `api.${dnsDomain}`;
}

/**
 * What every REST API in the account needs (design.md section 5, "Entry points"):
 *
 * - API Gateway's account-level CloudWatch role. Without it, the first API with access logs
 *   fails to deploy. Both are retained when the stack is deleted, so APIs keep logging.
 * - Only when the environment sets `dnsDomain`: the regional custom domain `api.<dnsDomain>`
 *   with TLS 1.2, a free ACM certificate validated by DNS in the existing hosted zone
 *   `hostedZoneId` (never created here: $0.50 a month, and the domain is the company's), an
 *   alias record, and `/platform/api/domain-name`. Projects map themselves to it with
 *   `AWS::ApiGatewayV2::ApiMapping` (multi-level base paths such as `orders/invoices` need a
 *   regional domain and the TLS 1.2 policy).
 */
export class ApiStack extends PlatformStack {
  readonly domain?: DomainName;

  constructor(scope: Construct, target: EnvironmentTarget) {
    super(scope, { target, part: "api", description: "API Gateway account settings and domain" });

    const role = new Role(this, "CloudWatchRole", {
      assumedBy: new ServicePrincipal("apigateway.amazonaws.com"),
      description: "API Gateway writes access and execution logs of every REST API in the account.",
      managedPolicies: [
        ManagedPolicy.fromAwsManagedPolicyName("service-role/AmazonAPIGatewayPushToCloudWatchLogs"),
      ],
    });
    role.applyRemovalPolicy(RemovalPolicy.RETAIN);
    suppress(
      role,
      "AwsSolutions-IAM4[Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AmazonAPIGatewayPushToCloudWatchLogs]",
      "AWS documents this managed policy for API Gateway's account-level logging role; it only creates and writes log groups, and AWS keeps it current.",
    );
    const account = new CfnAccount(this, "Account", { cloudWatchRoleArn: role.roleArn });
    account.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const { dnsDomain, hostedZoneId } = target.settings;
    if (dnsDomain === undefined || hostedZoneId === undefined) return;

    const name = apiDomainName(dnsDomain);
    // The zone may be dnsDomain itself or a parent such as example.com. Its name is only used
    // to complete relative record names, and every name below is fully qualified.
    const zone = HostedZone.fromHostedZoneAttributes(this, "Zone", {
      hostedZoneId,
      zoneName: dnsDomain,
    });
    const certificate = new Certificate(this, "Certificate", {
      domainName: name,
      validation: CertificateValidation.fromDns(zone),
    });
    this.domain = new DomainName(this, "Domain", {
      domainName: name,
      certificate,
      endpointType: EndpointType.REGIONAL,
      securityPolicy: SecurityPolicy.TLS_1_2,
    });
    new ARecord(this, "Alias", {
      zone,
      recordName: `${name}.`,
      target: RecordTarget.fromAlias(new ApiGatewayDomain(this.domain)),
    });
    this.publish(
      "DomainNameParameter",
      platformParameters.apiDomainName,
      this.domain.domainName,
      "The account's API custom domain. Each project maps its base path on it.",
    );
  }
}
