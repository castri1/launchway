import { suppress } from "@launchway/cdk-patterns";
import { Duration, RemovalPolicy } from "aws-cdk-lib";
import { ReadWriteType, Trail } from "aws-cdk-lib/aws-cloudtrail";
import { AnyPrincipal, Effect, PolicyStatement, ServicePrincipal } from "aws-cdk-lib/aws-iam";
import { BlockPublicAccess, Bucket, BucketEncryption, ObjectOwnership } from "aws-cdk-lib/aws-s3";
import type { Construct } from "constructs";
import { PlatformStack } from "../platform-stack.ts";
import type { AccountTarget } from "../targets.ts";

/** The trail's name, fixed so the bucket policy can name the trail's ARN. */
export const TRAIL_NAME = "platform";

/** How long trail logs are kept before S3 expires them. */
export const TRAIL_RETENTION_DAYS = 365;

/**
 * The `cloudTrail` module: one multi-region trail of management events (the first copy of
 * management events is free; S3 storage is the cost) into a private, SSE-S3 encrypted bucket
 * whose policy denies deleting log files to everyone and lets only this trail write. S3's own
 * lifecycle still expires them after a year. Log file validation is on, so tampering is detectable.
 *
 * Known limit (design.md section 5): an administrator of this account can still change the
 * bucket policy. A separate security account closes that gap later.
 */
export class CloudTrailStack extends PlatformStack {
  readonly trail: Trail;

  constructor(scope: Construct, target: AccountTarget) {
    super(scope, { target, part: "cloudtrail", description: "CloudTrail trail" });

    const bucket = new Bucket(this, "TrailLogs", {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      objectOwnership: ObjectOwnership.BUCKET_OWNER_ENFORCED,
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: [
        {
          id: "expire-trail-logs",
          expiration: Duration.days(TRAIL_RETENTION_DAYS),
          noncurrentVersionExpiration: Duration.days(1),
          expiredObjectDeleteMarker: false,
        },
      ],
    });
    bucket.addToResourcePolicy(
      new PolicyStatement({
        sid: "DenyDeletingTrailLogs",
        effect: Effect.DENY,
        principals: [new AnyPrincipal()],
        actions: ["s3:DeleteObject", "s3:DeleteObjectVersion"],
        resources: [bucket.arnForObjects("*")],
      }),
    );
    suppress(
      bucket,
      "AwsSolutions-S1",
      "This bucket holds CloudTrail logs, which already record every API call on it; access logs of the log bucket would need yet another bucket.",
    );

    // CloudTrail's access, as AWS recommends it (CloudTrail user guide, "Amazon S3 bucket policy
    // for CloudTrail"), with aws:SourceArn against the confused deputy problem: only this trail
    // may check the bucket and write to it. CDK's Trail adds the same statements without that
    // condition, so the trail gets a reference to the bucket, to which CDK can't add policy
    // statements. The ARN is built from the name: the trail's ARN attribute would make the
    // bucket policy depend on the trail, which must depend on the policy.
    const fromThisTrail = {
      principals: [new ServicePrincipal("cloudtrail.amazonaws.com")],
      conditions: {
        StringEquals: {
          "aws:SourceArn": this.formatArn({
            service: "cloudtrail",
            resource: "trail",
            resourceName: TRAIL_NAME,
          }),
        },
      },
    };
    bucket.addToResourcePolicy(
      new PolicyStatement({
        sid: "CloudTrailChecksBucket",
        actions: ["s3:GetBucketAcl"],
        resources: [bucket.bucketArn],
        ...fromThisTrail,
      }),
    );
    bucket.addToResourcePolicy(
      new PolicyStatement({
        sid: "CloudTrailWrites",
        actions: ["s3:PutObject"],
        resources: [bucket.arnForObjects(`AWSLogs/${this.account}/*`)],
        ...fromThisTrail,
        conditions: {
          StringEquals: {
            ...fromThisTrail.conditions.StringEquals,
            "s3:x-amz-acl": "bucket-owner-full-control",
          },
        },
      }),
    );

    this.trail = new Trail(this, "Trail", {
      trailName: TRAIL_NAME,
      bucket: Bucket.fromBucketName(this, "TrailLogsReference", bucket.bucketName),
      isMultiRegionTrail: true,
      includeGlobalServiceEvents: true,
      enableFileValidation: true,
      managementEvents: ReadWriteType.ALL,
      sendToCloudWatchLogs: false,
    });
    // CloudTrail checks the bucket policy when the trail is created.
    if (bucket.policy !== undefined) this.trail.node.addDependency(bucket.policy);
  }
}
