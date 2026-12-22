import { suppress } from "@launchway/cdk-patterns";
import { RemovalPolicy } from "aws-cdk-lib";
import { PolicyStatement } from "aws-cdk-lib/aws-iam";
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";
import {
  AwsCustomResource,
  AwsCustomResourcePolicy,
  PhysicalResourceId,
} from "aws-cdk-lib/custom-resources";
import type { Construct } from "constructs";
import { PlatformStack } from "../platform-stack.ts";
import type { AccountTarget } from "../targets.ts";
import { ALERTED_SEVERITIES, alertOnFindings } from "./findings.ts";

/** What Inspector scans: Lambda functions' dependencies. Container images (`ECR`) come when containers do. */
export const INSPECTOR_RESOURCE_TYPES = ["LAMBDA"];

/**
 * The `inspector` module: Amazon Inspector scanning of Lambda functions for known
 * vulnerabilities, billed per function scanned each month (15-day free trial). CloudFormation
 * has no resource that turns Inspector on, so the stack calls `inspector2:Enable` on create and
 * `inspector2:Disable` on delete: switching the module off stops the scans and their cost.
 * Active HIGH and CRITICAL findings go to the alerts topic.
 */
export class InspectorStack extends PlatformStack {
  constructor(scope: Construct, target: AccountTarget) {
    super(scope, { target, part: "inspector", description: "Inspector for Lambda" });

    const parameters = { resourceTypes: INSPECTOR_RESOURCE_TYPES, accountIds: [this.account] };
    const enable = new AwsCustomResource(this, "Inspector", {
      resourceType: "Custom::InspectorEnablement",
      onCreate: {
        service: "Inspector2",
        action: "Enable",
        parameters,
        physicalResourceId: PhysicalResourceId.of(`inspector-${this.account}-${this.region}`),
      },
      onDelete: { service: "Inspector2", action: "Disable", parameters },
      policy: AwsCustomResourcePolicy.fromStatements([
        new PolicyStatement({
          actions: ["inspector2:Enable", "inspector2:Disable"],
          resources: ["*"],
        }),
        new PolicyStatement({
          actions: ["iam:CreateServiceLinkedRole"],
          resources: [
            `arn:${this.partition}:iam::${this.account}:role/aws-service-role/inspector2.amazonaws.com/AWSServiceRoleForAmazonInspector2`,
          ],
          conditions: { StringEquals: { "iam:AWSServiceName": "inspector2.amazonaws.com" } },
        }),
      ]),
      installLatestAwsSdk: false,
      logGroup: new LogGroup(this, "InspectorEnablementLogs", {
        retention: RetentionDays.ONE_MONTH,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });
    suppress(
      enable,
      "AwsSolutions-IAM5[Resource::*]",
      'inspector2:Enable and Disable have no resource type in the Service Authorization Reference, so their only valid resource is "*".',
    );

    this.tuneCustomResourceProvider();

    // Inspector sends "Inspector2 Finding" events with a severity label and a status; closed
    // findings (a fixed vulnerability) don't alert.
    alertOnFindings(
      this,
      "FindingsToAlerts",
      "Active HIGH and CRITICAL Inspector findings to the alerts topic",
      {
        source: ["aws.inspector2"],
        detailType: ["Inspector2 Finding"],
        detail: { severity: [...ALERTED_SEVERITIES], status: ["ACTIVE"] },
      },
    );
  }
}
