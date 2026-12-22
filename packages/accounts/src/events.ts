import { platformParameters } from "@launchway/cdk-patterns";
import { CfnEventBus } from "aws-cdk-lib/aws-eventsv2";
import type { Construct } from "constructs";
import { PlatformStack } from "./platform-stack.ts";
import type { EnvironmentTarget } from "./targets.ts";

/** The bus name projects publish to and subscribe on (design.md section 5, "Events between projects"). */
export const BUS_NAME = "platform";

/**
 * The shared `platform` event bus: EventBridge's custom event bus (`AWS::EventsV2::EventBus`),
 * with no fixed cost. It keeps events for `events.retentionDays` (1, the included 24 hours, by
 * default). No resource policy: producers and consumers are in the same account and get
 * access through `grantPublish()` and their subscriptions.
 */
export class EventsStack extends PlatformStack {
  readonly bus: CfnEventBus;

  constructor(scope: Construct, target: EnvironmentTarget) {
    super(scope, { target, part: "events", description: "shared event bus" });

    this.bus = new CfnEventBus(this, "Bus", {
      name: BUS_NAME,
      description:
        "Events between projects. source = <domain>.<project>, detail-type = event name.",
      storageConfiguration: { retentionPeriodInDays: target.settings.events.retentionDays },
    });

    this.publish(
      "BusArnParameter",
      platformParameters.eventBusArn,
      this.bus.attrEventBusArn,
      "ARN of the shared platform event bus.",
    );
  }
}
