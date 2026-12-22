import { Duration, Stack } from "aws-cdk-lib";
import {
  Alarm,
  ComparisonOperator,
  type IAlarmAction,
  type Metric,
  Stats,
  TreatMissingData,
} from "aws-cdk-lib/aws-cloudwatch";
import { StringParameter } from "aws-cdk-lib/aws-ssm";
import type { Construct } from "constructs";
import { platformParameters } from "./parameters.ts";

/** The account's alerts topic, read from SSM during deployment, as an alarm action. */
export function alertsTopic(scope: Construct): IAlarmAction {
  const topicArn = StringParameter.valueForStringParameter(
    Stack.of(scope),
    platformParameters.alertsTopicArn,
  );
  return { bind: () => ({ alarmActionArn: topicArn }) };
}

/**
 * An alarm that fires when a count metric (such as Lambda `Errors` or API Gateway `5XXError`)
 * is 1 or more in a 5-minute period, and notifies the account's alerts topic. No data means
 * nothing happened, so it never alarms. Each alarm costs $0.10 a month after the account's
 * first 10.
 */
export function errorCountAlarm(
  scope: Construct,
  id: string,
  metric: Metric,
  description: string,
): Alarm {
  const alarm = new Alarm(scope, id, {
    alarmDescription: description,
    metric: metric.with({ period: Duration.minutes(5), statistic: Stats.SUM }),
    threshold: 1,
    evaluationPeriods: 1,
    comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    treatMissingData: TreatMissingData.NOT_BREACHING,
  });
  alarm.addAlarmAction(alertsTopic(scope));
  return alarm;
}
