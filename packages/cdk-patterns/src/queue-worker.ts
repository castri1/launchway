import { Duration } from "aws-cdk-lib";
import { Alarm, ComparisonOperator, Stats, TreatMissingData } from "aws-cdk-lib/aws-cloudwatch";
import { SqsEventSource } from "aws-cdk-lib/aws-lambda-event-sources";
import { Queue, QueueEncryption } from "aws-cdk-lib/aws-sqs";
import { Construct } from "constructs";
import { alertsTopic } from "./alarms.ts";
import { ProjectFunction, type ProjectFunctionProps } from "./function.ts";

/** A queue with SQS-managed encryption that only accepts TLS requests. */
export function secureQueue(
  scope: Construct,
  id: string,
  props: {
    retentionPeriod?: Duration;
    visibilityTimeout?: Duration;
    deadLetterQueue?: Queue;
    maxReceiveCount?: number;
  } = {},
): Queue {
  return new Queue(scope, id, {
    encryption: QueueEncryption.SQS_MANAGED,
    enforceSSL: true,
    ...(props.retentionPeriod ? { retentionPeriod: props.retentionPeriod } : {}),
    ...(props.visibilityTimeout ? { visibilityTimeout: props.visibilityTimeout } : {}),
    ...(props.deadLetterQueue
      ? {
          deadLetterQueue: {
            queue: props.deadLetterQueue,
            maxReceiveCount: props.maxReceiveCount ?? 3,
          },
        }
      : {}),
  });
}

/**
 * An alarm that fires as soon as a dead-letter queue holds a message, and notifies the account's
 * alerts topic (SSM `/platform/alerts/topic-arn`). Each alarm costs $0.10 a month after the
 * account's first 10.
 */
export function deadLetterAlarm(scope: Construct, id: string, queue: Queue, what: string): Alarm {
  const alarm = new Alarm(scope, id, {
    alarmDescription: `${what}: messages in the dead-letter queue ${queue.node.path}. Inspect them, fix the cause, then redrive them.`,
    metric: queue.metricApproximateNumberOfMessagesVisible({
      period: Duration.minutes(5),
      statistic: Stats.MAXIMUM,
    }),
    threshold: 1,
    evaluationPeriods: 1,
    comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    treatMissingData: TreatMissingData.NOT_BREACHING,
  });
  alarm.addAlarmAction(alertsTopic(scope));
  return alarm;
}

export interface QueueWorkerProps extends ProjectFunctionProps {
  /** Messages the function receives at once. Default: 10. */
  readonly batchSize?: number;
  /** How long to wait to fill a batch (0 to 5 minutes). Default: no wait. */
  readonly maxBatchingWindow?: Duration;
  /** Receives before a message moves to the dead-letter queue. Default: 3. */
  readonly maxReceiveCount?: number;
  /** Limits concurrent function instances for this queue (2–1000). Default: no limit. */
  readonly maxConcurrency?: number;
  /**
   * Creates the dead-letter alarm and the function's error alarm, which notify the account's
   * alerts topic ($0.10 a month each after the first 10 alarms). Default: true.
   */
  readonly alarms?: boolean;
}

/**
 * An SQS queue processed by a Lambda function, with a dead-letter queue and two alarms: one when
 * a message reaches the dead-letter queue, and the function's own error alarm
 * (`worker.function.errorAlarm`, from `ProjectFunction`). Both queues use SQS-managed encryption and require TLS. The function
 * reports partial batch failures: return `{ batchItemFailures: [{ itemIdentifier: messageId }] }`
 * so only the failed messages are retried.
 *
 * Grant senders with `worker.queue.grantSendMessages(...)`, or deliver events to it with
 * `EventSubscription`.
 */
export class QueueWorker extends Construct {
  readonly queue: Queue;
  readonly deadLetterQueue: Queue;
  readonly function: ProjectFunction;
  readonly deadLetterAlarm?: Alarm;

  constructor(scope: Construct, id: string, props: QueueWorkerProps) {
    super(scope, id);
    const timeout = props.timeout ?? Duration.seconds(30);
    const batchingWindow = props.maxBatchingWindow?.toSeconds() ?? 0;
    this.function = new ProjectFunction(this, "Function", { ...props, timeout });
    this.deadLetterQueue = secureQueue(this, "DeadLetterQueue", {
      retentionPeriod: Duration.days(14),
    });
    this.queue = secureQueue(this, "Queue", {
      // AWS recommends six times the function timeout plus the batching window, so a message
      // doesn't become visible again while its batch waits or runs, or while Lambda retries a
      // throttled batch (Lambda developer guide, "Creating and configuring an Amazon SQS event
      // source mapping").
      visibilityTimeout: Duration.seconds(timeout.toSeconds() * 6 + batchingWindow),
      deadLetterQueue: this.deadLetterQueue,
      maxReceiveCount: props.maxReceiveCount ?? 3,
    });
    this.function.addEventSource(
      new SqsEventSource(this.queue, {
        batchSize: props.batchSize ?? 10,
        reportBatchItemFailures: true,
        ...(props.maxBatchingWindow ? { maxBatchingWindow: props.maxBatchingWindow } : {}),
        ...(props.maxConcurrency ? { maxConcurrency: props.maxConcurrency } : {}),
      }),
    );
    if (props.alarms ?? true) {
      this.deadLetterAlarm = deadLetterAlarm(this, "DeadLetterAlarm", this.deadLetterQueue, id);
    }
  }
}
