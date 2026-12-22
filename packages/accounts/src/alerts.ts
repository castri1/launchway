import { platformParameters } from "@launchway/cdk-patterns";
import { ArnFormat } from "aws-cdk-lib";
import { PolicyStatement, ServicePrincipal } from "aws-cdk-lib/aws-iam";
import { Topic } from "aws-cdk-lib/aws-sns";
import { EmailSubscription } from "aws-cdk-lib/aws-sns-subscriptions";
import type { Construct } from "constructs";
import { PlatformStack } from "./platform-stack.ts";
import type { AccountTarget } from "./targets.ts";

/**
 * The account's alerts topic (SNS, no fixed cost), with an email subscription. Every pattern
 * alarm notifies it through `/platform/alerts/topic-arn`, and so do the EventBridge rules of
 * the security modules (GuardDuty, Security Hub, Inspector) with their HIGH and CRITICAL
 * findings.
 *
 * Encryption: the topic has no server-side encryption. With the AWS-managed key (`aws/sns`),
 * CloudWatch alarms can't publish, because that key's policy can't be changed to allow the
 * CloudWatch service; the only alternative is a customer-managed key ($1 a month, which needs
 * approval). Alarm notifications carry alarm names and states, and findings carry resource
 * IDs and addresses, not application data. Publishing requires
 * TLS (`enforceSSL`). cdk-nag 3 has no SNS encryption rule, so nothing is suppressed.
 */
export class AlertsStack extends PlatformStack {
  readonly topic: Topic;

  constructor(scope: Construct, target: AccountTarget) {
    super(scope, { target, part: "alerts", description: "alerts topic" });

    this.topic = new Topic(this, "Topic", {
      topicName: "platform-alerts",
      displayName: `Launchway alerts (${target.name})`,
      enforceSSL: true,
    });
    // The topic policy replaces SNS's default one, so CloudWatch alarms of this account are
    // allowed explicitly.
    this.topic.addToResourcePolicy(
      new PolicyStatement({
        sid: "CloudWatchAlarmsOfThisAccount",
        principals: [new ServicePrincipal("cloudwatch.amazonaws.com")],
        actions: ["sns:Publish"],
        resources: [this.topic.topicArn],
        conditions: {
          StringEquals: { "aws:SourceAccount": this.account },
          ArnLike: {
            "aws:SourceArn": this.formatArn({
              service: "cloudwatch",
              resource: "alarm",
              resourceName: "*",
              arnFormat: ArnFormat.COLON_RESOURCE_NAME,
            }),
          },
        },
      }),
    );
    // EventBridge rules of this account: the security modules send their findings here.
    this.topic.addToResourcePolicy(
      new PolicyStatement({
        sid: "EventBridgeRulesOfThisAccount",
        principals: [new ServicePrincipal("events.amazonaws.com")],
        actions: ["sns:Publish"],
        resources: [this.topic.topicArn],
        conditions: {
          StringEquals: { "aws:SourceAccount": this.account },
          ArnLike: {
            "aws:SourceArn": this.formatArn({
              service: "events",
              resource: "rule",
              resourceName: "*",
            }),
          },
        },
      }),
    );
    // A person confirms the subscription from the email AWS sends after the deploy.
    this.topic.addSubscription(new EmailSubscription(target.settings.alertEmail));

    this.publish(
      "TopicArnParameter",
      platformParameters.alertsTopicArn,
      this.topic.topicArn,
      "ARN of the account's alerts topic. Pattern alarms notify it.",
    );
  }
}
