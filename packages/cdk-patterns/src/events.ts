import { Duration, Stack } from "aws-cdk-lib";
import type { Alarm } from "aws-cdk-lib/aws-cloudwatch";
import { CfnSubscriber } from "aws-cdk-lib/aws-eventsv2";
import {
  Grant,
  type IGrantable,
  PolicyStatement,
  Role,
  ServicePrincipal,
} from "aws-cdk-lib/aws-iam";
import { type IFunction, Function as LambdaFunction } from "aws-cdk-lib/aws-lambda";
import type { IQueue, Queue } from "aws-cdk-lib/aws-sqs";
import { StringParameter } from "aws-cdk-lib/aws-ssm";
import { Construct } from "constructs";
import { ProjectStack } from "./app.ts";
import { platformParameters } from "./parameters.ts";
import { deadLetterAlarm, secureQueue } from "./queue-worker.ts";
import { suppress } from "./suppress.ts";

/** `source` of every event: `<domain>.<project>`, such as `orders.orders-api`. */
const SOURCE = /^[a-z][a-z0-9]*(-[a-z0-9]+)*\.[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
/** `detail-type`: the event name, such as `OrderCreated`. */
const DETAIL_TYPE = /^[A-Z][A-Za-z0-9]*$/;

/** The environment variables `grantPublish()` adds to a Lambda function. */
export const EVENT_BUS_ARN_VARIABLE = "EVENT_BUS_ARN";
export const EVENT_SOURCE_VARIABLE = "EVENT_SOURCE";

/**
 * The account's shared `platform` event bus (design.md section 5, "Events between projects").
 * Its ARN is read from SSM during deployment, so projects deploy in any order.
 */
export class PlatformBus {
  /** The bus for a construct's stack. */
  static of(scope: Construct): PlatformBus {
    return new PlatformBus(scope);
  }

  /** The bus ARN, a deploy-time value. */
  readonly busArn: string;
  private readonly scope: Construct;

  private constructor(scope: Construct) {
    this.scope = scope;
    this.busArn = StringParameter.valueForStringParameter(
      Stack.of(scope),
      platformParameters.eventBusArn,
    );
  }

  /**
   * Allows `events:PutEvents` on the bus, only for events whose `source` is this project's
   * (`<domain>.<project>`), so no project can publish as another. When the grantee is a Lambda
   * function, it also gets the environment variables `EVENT_BUS_ARN` and `EVENT_SOURCE`, the
   * values to publish with.
   */
  grantPublish(grantee: IGrantable): Grant {
    const source = ProjectStack.of(this.scope).eventSource;
    if (grantee instanceof LambdaFunction) {
      grantee.addEnvironment(EVENT_BUS_ARN_VARIABLE, this.busArn);
      grantee.addEnvironment(EVENT_SOURCE_VARIABLE, source);
    }
    return Grant.addToPrincipal({
      grantee,
      actions: ["events:PutEvents"],
      resourceArns: [this.busArn],
      // `events:source` holds the source of every entry in the call (ArrayOfString), so every
      // one must match; the Null check stops a call without a source from passing vacuously.
      // Service Authorization Reference, Amazon EventBridge: PutEvents on event-busv2.
      conditions: {
        "ForAllValues:StringEquals": { "events:source": [source] },
        Null: { "events:source": "false" },
      },
    });
  }
}

/** Shortcut for `PlatformBus.of(scope).grantPublish(grantee)`. */
export function grantPublish(scope: Construct, grantee: IGrantable): Grant {
  return PlatformBus.of(scope).grantPublish(grantee);
}

/** Where a subscription delivers its events: one queue or one Lambda function. */
export type SubscriptionTarget = { readonly queue: IQueue } | { readonly function: IFunction };

export interface EventSubscriptionProps {
  /**
   * The subscription name, unique within the project, such as `order-created`. The subscriber
   * on the bus is named `<domain>-<project>-<name>`. Changing it replaces the subscription.
   */
  readonly name: string;
  /** The events to receive: their `source` (`<domain>.<project>`) and `detail-type` (event name). */
  readonly filter: {
    readonly source: string | readonly string[];
    readonly detailType: string | readonly string[];
  };
  /** Where events go. Changing it replaces the subscription. */
  readonly target: SubscriptionTarget;
  /** Delivery attempts after the first one fails, a whole number from 0 to 185. Default: 10. */
  readonly maxRetryAttempts?: number;
  /** Retries stop when an event is this old: whole seconds, 1 minute to 24 hours. Default: 1 hour. */
  readonly maxEventAge?: Duration;
  /**
   * Where a new subscription starts. `retained` (default) delivers the events the bus still
   * keeps (24 hours by default), so nothing published while a subscription is replaced is
   * missed; consumers must therefore handle an event twice. `latest` starts with new events.
   * Changing it replaces the subscription.
   */
  readonly startFrom?: "retained" | "latest";
  /**
   * Events per delivery: up to 10 for a queue, up to 100 for a Lambda function. Default: the
   * service's default for the target (10 for both).
   */
  readonly maxBatchSize?: number;
  /**
   * Creates the dead-letter alarm, which notifies the account's alerts topic ($0.10 a month after
   * the first 10 alarms). Default: true.
   */
  readonly alarms?: boolean;
  readonly description?: string;
}

/**
 * A subscription to the shared `platform` bus: a filter, a target, retries, a dead-letter
 * queue for events that could not be delivered, an alarm on that queue, and the role
 * EventBridge uses to deliver. Only the CloudFormation-level class exists for this bus type
 * (`AWS::EventsV2::Subscriber`), so this pattern wraps it.
 */
export class EventSubscription extends Construct {
  readonly subscriber: CfnSubscriber;
  /** Events that could not be delivered after all retries. */
  readonly deadLetterQueue: Queue;
  /** The role EventBridge assumes to deliver to the target and the dead-letter queue. */
  readonly role: Role;
  readonly deadLetterAlarm?: Alarm;

  constructor(scope: Construct, id: string, props: EventSubscriptionProps) {
    super(scope, id);
    const stack = ProjectStack.of(this);
    const sources = list(props.filter.source);
    const detailTypes = list(props.filter.detailType);
    for (const source of sources) {
      if (!SOURCE.test(source)) {
        throw new Error(
          `EventSubscription ${id}: source "${source}" must be <domain>.<project>, such as orders.orders-api.`,
        );
      }
    }
    for (const detailType of detailTypes) {
      if (!DETAIL_TYPE.test(detailType)) {
        throw new Error(
          `EventSubscription ${id}: detail-type "${detailType}" must be the event name in PascalCase, such as OrderCreated.`,
        );
      }
    }
    if (!/^[a-z][a-z0-9-]*$/.test(props.name)) {
      throw new Error(
        `EventSubscription ${id}: name "${props.name}" must be lowercase letters, digits and dashes.`,
      );
    }
    if (sources.length === 0 || detailTypes.length === 0) {
      throw new Error(
        `EventSubscription ${id}: the filter needs at least one source and detail-type.`,
      );
    }
    checkDeliveryLimits(id, props);

    const bus = PlatformBus.of(this);
    this.role = new Role(this, "DeliveryRole", {
      description: `EventBridge delivers ${stack.domain}/${stack.project} subscription ${props.name}`,
      assumedBy: new ServicePrincipal("events.amazonaws.com", {
        conditions: { StringEquals: { "aws:SourceAccount": stack.account } },
      }),
    });

    let targetArn: string;
    if ("queue" in props.target) {
      targetArn = props.target.queue.queueArn;
      this.role.addToPolicy(
        new PolicyStatement({ actions: ["sqs:SendMessage"], resources: [targetArn] }),
      );
    } else {
      targetArn = props.target.function.functionArn;
      this.role.addToPolicy(
        new PolicyStatement({ actions: ["lambda:InvokeFunction"], resources: [targetArn] }),
      );
    }

    this.deadLetterQueue = secureQueue(this, "DeadLetterQueue", {
      retentionPeriod: Duration.days(14),
    });
    suppress(
      this.deadLetterQueue,
      "AwsSolutions-SQS3",
      "This queue is the dead-letter queue of an EventBridge subscription (OnFailureConfiguration); cdk-nag only recognizes dead-letter queues of other SQS queues.",
    );
    this.role.addToPolicy(
      new PolicyStatement({
        actions: ["sqs:SendMessage"],
        resources: [this.deadLetterQueue.queueArn],
      }),
    );

    const maxEventAge = props.maxEventAge ?? Duration.hours(1);
    const startFrom = props.startFrom ?? "retained";
    this.subscriber = new CfnSubscriber(this, "Subscriber", {
      name: `${stack.domain}-${stack.project}-${props.name}`,
      ...(props.description !== undefined ? { description: props.description } : {}),
      eventBusArn: bus.busArn,
      type: "UNORDERED",
      state: "RUNNING",
      filterConfiguration: {
        filters: [
          {
            scope: "DATA",
            pattern: JSON.stringify({ source: sources, "detail-type": detailTypes }),
          },
        ],
      },
      invokeConfiguration: {
        targetArn,
        roleArn: this.role.roleArn,
        ...("function" in props.target
          ? { lambdaParameters: { invocationType: "REQUEST_RESPONSE" } }
          : {}),
      },
      retryPolicy: {
        maxRetryAttempts: props.maxRetryAttempts ?? 10,
        maxEventAgeInSeconds: maxEventAge.toSeconds(),
        retryStrategy: "ALL",
      },
      onFailureConfiguration: { arn: this.deadLetterQueue.queueArn },
      ...(startFrom === "retained"
        ? { startingPosition: "POINT_IN_TIME", pointInTimeConfiguration: { pointType: "HORIZON" } }
        : { startingPosition: "LATEST" }),
      ...(props.maxBatchSize !== undefined
        ? { batchConfiguration: { maxBatchSize: props.maxBatchSize } }
        : {}),
    });
    // The subscriber is created only once its role can deliver.
    this.subscriber.node.addDependency(this.role);

    // EventBridge may also deliver to the dead-letter queue as a service; allow only this subscriber.
    this.deadLetterQueue.addToResourcePolicy(
      new PolicyStatement({
        principals: [new ServicePrincipal("events.amazonaws.com")],
        actions: ["sqs:SendMessage"],
        resources: [this.deadLetterQueue.queueArn],
        conditions: { ArnEquals: { "aws:SourceArn": this.subscriber.attrSubscriberArn } },
      }),
    );

    if (props.alarms ?? true) {
      this.deadLetterAlarm = deadLetterAlarm(
        this,
        "DeadLetterAlarm",
        this.deadLetterQueue,
        `Subscription ${props.name}`,
      );
    }
  }
}

/**
 * The limits of `AWS::EventsV2::Subscriber` (CloudFormation reference, BatchConfiguration and
 * RetryPolicy), checked here so a mistake fails synthesis instead of the deployment.
 */
const LIMITS = {
  /** MaxBatchSize per target: 10 for Amazon SQS, 100 for Lambda. */
  maxBatchSize: { queue: 10, function: 100 },
  maxRetryAttempts: { min: 0, max: 185 },
  maxEventAgeSeconds: { min: 60, max: 86_400 },
} as const;

function checkDeliveryLimits(id: string, props: EventSubscriptionProps): void {
  const prefix = `EventSubscription ${id}`;
  if (props.maxBatchSize !== undefined) {
    const target = "queue" in props.target ? "queue" : "function";
    const max = LIMITS.maxBatchSize[target];
    if (
      !Number.isInteger(props.maxBatchSize) ||
      props.maxBatchSize < 1 ||
      props.maxBatchSize > max
    ) {
      throw new Error(
        `${prefix}: maxBatchSize ${props.maxBatchSize} is out of range. A ${target === "queue" ? "queue" : "Lambda function"} target takes 1 to ${max} events per delivery.`,
      );
    }
  }
  if (props.maxRetryAttempts !== undefined) {
    const { min, max } = LIMITS.maxRetryAttempts;
    const n = props.maxRetryAttempts;
    if (!Number.isInteger(n) || n < min || n > max) {
      throw new Error(
        `${prefix}: maxRetryAttempts ${n} is out of range. Use a whole number from ${min} to ${max}.`,
      );
    }
  }
  if (props.maxEventAge !== undefined) {
    const { min, max } = LIMITS.maxEventAgeSeconds;
    const seconds = props.maxEventAge.toSeconds({ integral: false });
    if (!Number.isInteger(seconds) || seconds < min || seconds > max) {
      throw new Error(
        `${prefix}: maxEventAge ${seconds} seconds is out of range. Use whole seconds from 1 minute to 24 hours, such as Duration.hours(1).`,
      );
    }
  }
}

function list(value: string | readonly string[]): string[] {
  return typeof value === "string" ? [value] : [...value];
}
