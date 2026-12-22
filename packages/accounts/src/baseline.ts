import { suppress } from "@launchway/cdk-patterns";
import { RemovalPolicy } from "aws-cdk-lib";
import { CfnAnalyzer } from "aws-cdk-lib/aws-accessanalyzer";
import { CfnBudget } from "aws-cdk-lib/aws-budgets";
import { CfnSnapshotBlockPublicAccess } from "aws-cdk-lib/aws-ec2";
import { PolicyStatement } from "aws-cdk-lib/aws-iam";
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";
import {
  AwsCustomResource,
  AwsCustomResourcePolicy,
  type AwsSdkCall,
  PhysicalResourceId,
} from "aws-cdk-lib/custom-resources";
import type { Construct } from "constructs";
import { PlatformStack } from "./platform-stack.ts";
import type { AccountTarget } from "./targets.ts";

/** The thresholds of the budget alert: 80% of actual spend and 100% of forecast spend. */
export const BUDGET_ACTUAL_PERCENT = 80;
export const BUDGET_FORECAST_PERCENT = 100;

/**
 * The always-on security baseline and the budget alert, in every account (design.md section 5,
 * "Security controls"). Everything here is free; one budget of the two free per account.
 */
export class BaselineStack extends PlatformStack {
  constructor(scope: Construct, target: AccountTarget) {
    super(scope, { target, part: "baseline", description: "security baseline and budget" });

    // Account-level settings with no CloudFormation resource are set by a call during the
    // deploy. There is no onDelete: deleting the stack leaves the setting as it is, because
    // undoing it would silently weaken the account.
    const logGroup = new LogGroup(this, "AccountSettingsLogs", {
      retention: RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const setting = (id: string, call: AwsSdkCall, actions: string[]) => {
      const resource = new AwsCustomResource(this, id, {
        resourceType: `Custom::${id}`,
        onCreate: call,
        onUpdate: call,
        policy: AwsCustomResourcePolicy.fromStatements([
          new PolicyStatement({ actions, resources: ["*"] }),
        ]),
        installLatestAwsSdk: false,
        logGroup,
      });
      suppress(
        resource,
        "AwsSolutions-IAM5[Resource::*]",
        `${actions.join(", ")} sets an account-wide setting and has no resource type in the Service Authorization Reference, so the only valid resource is "*".`,
      );
      return resource;
    };

    setting(
      "S3AccountPublicAccessBlock",
      {
        service: "S3Control",
        action: "PutPublicAccessBlock",
        parameters: {
          AccountId: this.account,
          PublicAccessBlockConfiguration: {
            BlockPublicAcls: true,
            IgnorePublicAcls: true,
            BlockPublicPolicy: true,
            RestrictPublicBuckets: true,
          },
        },
        physicalResourceId: PhysicalResourceId.of(`s3-account-public-access-block-${this.account}`),
      },
      ["s3:PutAccountPublicAccessBlock"],
    );

    setting(
      "EbsEncryptionByDefault",
      {
        service: "EC2",
        action: "EnableEbsEncryptionByDefault",
        parameters: {},
        physicalResourceId: PhysicalResourceId.of(
          `ebs-encryption-by-default-${this.account}-${this.region}`,
        ),
      },
      ["ec2:EnableEbsEncryptionByDefault"],
    );

    // Retained, like the two settings above: deleting the stack must not allow public sharing.
    new CfnSnapshotBlockPublicAccess(this, "SnapshotBlockPublicAccess", {
      state: "block-all-sharing",
    }).applyRemovalPolicy(RemovalPolicy.RETAIN);

    new CfnAnalyzer(this, "ExternalAccessAnalyzer", {
      analyzerName: "platform-external-access",
      type: "ACCOUNT",
    });

    const { monthlyUsd, email } = target.settings.budget;
    const subscribers = [{ subscriptionType: "EMAIL", address: email }];
    new CfnBudget(this, "MonthlyBudget", {
      budget: {
        budgetName: "platform-monthly-cost",
        budgetType: "COST",
        timeUnit: "MONTHLY",
        budgetLimit: { amount: monthlyUsd, unit: "USD" },
      },
      notificationsWithSubscribers: [
        {
          notification: {
            notificationType: "ACTUAL",
            comparisonOperator: "GREATER_THAN",
            threshold: BUDGET_ACTUAL_PERCENT,
            thresholdType: "PERCENTAGE",
          },
          subscribers,
        },
        {
          notification: {
            notificationType: "FORECASTED",
            comparisonOperator: "GREATER_THAN",
            threshold: BUDGET_FORECAST_PERCENT,
            thresholdType: "PERCENTAGE",
          },
          subscribers,
        },
      ],
    });

    this.tuneCustomResourceProvider();
  }
}
