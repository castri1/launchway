import { suppress } from "@launchway/cdk-patterns";
import { Duration, RemovalPolicy } from "aws-cdk-lib";
import { PolicyStatement, ServicePrincipal } from "aws-cdk-lib/aws-iam";
import { BlockPublicAccess, Bucket, BucketEncryption, ObjectOwnership } from "aws-cdk-lib/aws-s3";
import type { Construct } from "constructs";
import { PlatformStack } from "./platform-stack.ts";
import type { EnvironmentTarget } from "./targets.ts";

/** SSM parameters for the frontend files bucket. Sites read them to build their origin. */
export const frontendParameters = {
  bucketName: "/platform/frontends/bucket-name",
  bucketArn: "/platform/frontends/bucket-arn",
} as const;

/** How long replaced or deleted files are kept, so open pages of the previous version keep working. */
export const NONCURRENT_DAYS = 30;

/**
 * The bucket for every frontend's static files (design.md section 5, "Frontends and sites").
 * Frontends upload under `<domain>/<frontend>/`; any CloudFront distribution of this account
 * reads it through Origin Access Control, so adding a site never changes the bucket.
 */
export class FrontendsStack extends PlatformStack {
  readonly bucket: Bucket;

  constructor(scope: Construct, target: EnvironmentTarget) {
    super(scope, { target, part: "frontends", description: "frontend files bucket" });

    this.bucket = new Bucket(this, "Files", {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      objectOwnership: ObjectOwnership.BUCKET_OWNER_ENFORCED,
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: [
        {
          id: "expire-old-versions",
          noncurrentVersionExpiration: Duration.days(NONCURRENT_DAYS),
          expiredObjectDeleteMarker: true,
          abortIncompleteMultipartUploadAfter: Duration.days(7),
        },
      ],
    });
    this.bucket.addToResourcePolicy(
      new PolicyStatement({
        sid: "CloudFrontDistributionsOfThisAccount",
        principals: [new ServicePrincipal("cloudfront.amazonaws.com")],
        actions: ["s3:GetObject"],
        resources: [this.bucket.arnForObjects("*")],
        conditions: {
          StringLike: {
            "AWS:SourceArn": `arn:${this.partition}:cloudfront::${this.account}:distribution/*`,
          },
          StringEquals: { "AWS:SourceAccount": this.account },
        },
      }),
    );
    suppress(
      this.bucket,
      "AwsSolutions-S1",
      "Server access logs would add a second bucket and storage per request; reads are logged by each site's CloudFront distribution, and uploads come only from pipelines (CloudTrail module).",
    );

    this.publish(
      "BucketNameParameter",
      frontendParameters.bucketName,
      this.bucket.bucketName,
      "Name of the bucket for frontend files.",
    );
    this.publish(
      "BucketArnParameter",
      frontendParameters.bucketArn,
      this.bucket.bucketArn,
      "ARN of the bucket for frontend files.",
    );
  }
}
