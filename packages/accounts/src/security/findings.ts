import { platformParameters } from "@launchway/cdk-patterns";
import { type EventPattern, Rule } from "aws-cdk-lib/aws-events";
import { SnsTopic } from "aws-cdk-lib/aws-events-targets";
import { Topic } from "aws-cdk-lib/aws-sns";
import { StringParameter } from "aws-cdk-lib/aws-ssm";
import type { PlatformStack } from "../platform-stack.ts";

/** The severity labels that reach the alerts topic. Lower ones stay in the service's console. */
export const ALERTED_SEVERITIES = ["HIGH", "CRITICAL"] as const;

/**
 * Sends a security service's findings to the account's alerts topic: an EventBridge rule on the
 * account's default bus, where AWS services publish their findings, with the topic from
 * `/platform/alerts/topic-arn` as its target. The rule lives in the module's own stack, so
 * switching the module on or off changes only that stack. The alerts topic's policy lets
 * EventBridge rules of the account publish.
 *
 * The email carries the whole event, finding included. Only HIGH and CRITICAL findings match
 * (`pattern` says how each service writes its severity), to keep the noise down.
 */
export function alertOnFindings(
  stack: PlatformStack,
  id: string,
  description: string,
  pattern: EventPattern,
): Rule {
  const topic = Topic.fromTopicArn(
    stack,
    `${id}AlertsTopic`,
    StringParameter.valueForStringParameter(stack, platformParameters.alertsTopicArn),
  );
  return new Rule(stack, id, {
    description,
    eventPattern: pattern,
    targets: [new SnsTopic(topic)],
  });
}
