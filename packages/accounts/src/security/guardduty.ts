import { CfnDetector } from "aws-cdk-lib/aws-guardduty";
import type { Construct } from "constructs";
import { PlatformStack } from "../platform-stack.ts";
import type { AccountTarget } from "../targets.ts";
import { alertOnFindings } from "./findings.ts";

/**
 * GuardDuty's paid protection plans beyond the base detector, by their DetectorFeatureConfiguration
 * names: every valid name in the GuardDuty API reference except `EKS_RUNTIME_MONITORING`
 * (https://docs.aws.amazon.com/guardduty/latest/APIReference/API_DetectorFeatureConfiguration.html).
 *
 * CreateDetector turns on every feature the request doesn't list, so each plan is listed here
 * as `DISABLED`. When AWS adds a plan, add its name here, or new detectors get it turned on.
 * `EKS_RUNTIME_MONITORING` is left out: the API rejects it together with `RUNTIME_MONITORING`,
 * which already covers EKS.
 */
export const EXTRA_PLANS = [
  "S3_DATA_EVENTS",
  "EKS_AUDIT_LOGS",
  "EBS_MALWARE_PROTECTION",
  "RDS_LOGIN_EVENTS",
  "LAMBDA_NETWORK_LOGS",
  "RUNTIME_MONITORING",
  "AI_PROTECTION",
  "AI_ANALYST",
] as const;

/** GuardDuty's lowest HIGH severity: HIGH is 7.0 to 8.9 and CRITICAL 9.0 to 10.0. */
export const GUARDDUTY_HIGH_SEVERITY = 7;

/**
 * The `guardDuty` module: GuardDuty's detector for the account and region. AWS charges by the
 * volume of events, logs and protected resources analysed, with a 30-day free trial. The
 * region can have only one detector: deleting one made by hand comes first.
 *
 * HIGH and CRITICAL findings go to the alerts topic. GuardDuty sends a finding to EventBridge
 * when it is created and again, aggregated, when it recurs (`findingPublishingFrequency`).
 */
export class GuardDutyStack extends PlatformStack {
  readonly detector: CfnDetector;

  constructor(scope: Construct, target: AccountTarget) {
    super(scope, { target, part: "guardduty", description: "GuardDuty detector" });
    this.detector = new CfnDetector(this, "Detector", {
      enable: true,
      findingPublishingFrequency: "SIX_HOURS",
      // Only the base protection (CloudTrail management events, VPC flow logs, DNS logs). The
      // extra protection plans each cost more, so they are off until someone asks for them.
      features: EXTRA_PLANS.map((name) => ({ name, status: "DISABLED" })),
    });

    // GuardDuty writes severity as a number ("Severity levels of GuardDuty findings").
    alertOnFindings(
      this,
      "FindingsToAlerts",
      "HIGH and CRITICAL GuardDuty findings to the alerts topic",
      {
        source: ["aws.guardduty"],
        detailType: ["GuardDuty Finding"],
        detail: { severity: [{ numeric: [">=", GUARDDUTY_HIGH_SEVERITY] }] },
      },
    );
  }
}
