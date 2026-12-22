import { suppress } from "@launchway/cdk-patterns";
import { Duration, RemovalPolicy } from "aws-cdk-lib";
import { CfnConfigurationRecorder, CfnDeliveryChannel } from "aws-cdk-lib/aws-config";
import { ManagedPolicy, PolicyStatement, Role, ServicePrincipal } from "aws-cdk-lib/aws-iam";
import {
  BlockPublicAccess,
  Bucket,
  BucketEncryption,
  type CfnBucket,
  ObjectOwnership,
} from "aws-cdk-lib/aws-s3";
import { CfnHub, CfnStandard } from "aws-cdk-lib/aws-securityhub";
import type { Construct } from "constructs";
import { PlatformStack } from "../platform-stack.ts";
import type { AccountTarget } from "../targets.ts";
import { ALERTED_SEVERITIES, alertOnFindings } from "./findings.ts";

/**
 * The resource types AWS Config records: the ones Launchway creates or the baseline guards, so
 * the Foundational Security Best Practices controls about them get real findings. Recording
 * everything costs more for no benefit (AWS Config bills each configuration item recorded).
 * Controls about types not listed report WARNING; add the type here when a project starts
 * using it. `AWS::Config::ResourceCompliance` is left out, as Security Hub's documentation
 * recommends, to save cost. Global types (IAM) are recorded because each account uses one
 * region.
 */
export const RECORDED_RESOURCE_TYPES = [
  "AWS::ApiGateway::RestApi",
  "AWS::ApiGateway::Stage",
  "AWS::ApiGatewayV2::Api",
  "AWS::ApiGatewayV2::Stage",
  "AWS::CloudFront::Distribution",
  "AWS::CloudTrail::Trail",
  "AWS::CodeBuild::Project",
  "AWS::DynamoDB::Table",
  "AWS::EC2::EIP",
  "AWS::EC2::Instance",
  "AWS::EC2::NatGateway",
  "AWS::EC2::NetworkAcl",
  "AWS::EC2::SecurityGroup",
  "AWS::EC2::Subnet",
  "AWS::EC2::VPC",
  "AWS::EC2::Volume",
  "AWS::ECR::Repository",
  "AWS::IAM::Policy",
  "AWS::IAM::Role",
  "AWS::IAM::User",
  "AWS::KMS::Key",
  "AWS::Lambda::Function",
  "AWS::RDS::DBCluster",
  "AWS::RDS::DBClusterSnapshot",
  "AWS::RDS::DBInstance",
  "AWS::S3::AccountPublicAccessBlock",
  "AWS::S3::Bucket",
  "AWS::SNS::Topic",
  "AWS::SQS::Queue",
  "AWS::SecretsManager::Secret",
  "AWS::WAFv2::WebACL",
] as const;

/** AWS Foundational Security Best Practices v1.0.0. */
export const FSBP_STANDARD = "standards/aws-foundational-security-best-practices/v/1.0.0";

/**
 * The `securityHub` module: Security Hub CSPM with the AWS Foundational Security Best Practices
 * standard. Its controls run as AWS Config rules, and with Security Hub CSPM alone AWS Config
 * must record resources (Security Hub CSPM user guide, "Enabling and configuring AWS Config"),
 * so this stack also creates a configuration recorder limited to `RECORDED_RESOURCE_TYPES`
 * and its delivery bucket. Costs are by usage: Security Hub per check and finding, AWS Config
 * per configuration item and rule evaluation (30-day free trial for Security Hub). Failed
 * HIGH and CRITICAL controls go to the alerts topic.
 *
 * A region holds one configuration recorder: an account that already has one (made by hand or
 * by Control Tower) must remove it, or this stack fails.
 */
export class SecurityHubStack extends PlatformStack {
  constructor(scope: Construct, target: AccountTarget) {
    super(scope, { target, part: "securityhub", description: "Security Hub and AWS Config" });

    const bucket = new Bucket(this, "ConfigHistory", {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      objectOwnership: ObjectOwnership.BUCKET_OWNER_ENFORCED,
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: [{ id: "expire-config-history", expiration: Duration.days(365) }],
    });
    suppress(
      bucket,
      "AwsSolutions-S1",
      "Only AWS Config writes configuration history here; access logs would need another bucket and add storage cost for no security benefit.",
    );
    const deliveryPrefix = `AWSLogs/${this.account}/Config/*`;
    const fromConfig = {
      principals: [new ServicePrincipal("config.amazonaws.com")],
      conditions: { StringEquals: { "AWS:SourceAccount": this.account } },
    };
    bucket.addToResourcePolicy(
      new PolicyStatement({
        sid: "ConfigChecksBucket",
        actions: ["s3:GetBucketAcl", "s3:ListBucket"],
        resources: [bucket.bucketArn],
        ...fromConfig,
      }),
    );
    bucket.addToResourcePolicy(
      new PolicyStatement({
        sid: "ConfigDelivers",
        actions: ["s3:PutObject"],
        resources: [bucket.arnForObjects(deliveryPrefix)],
        ...fromConfig,
      }),
    );

    const role = new Role(this, "ConfigRole", {
      assumedBy: new ServicePrincipal("config.amazonaws.com"),
      description: "AWS Config reads the recorded resources' configuration.",
      managedPolicies: [ManagedPolicy.fromAwsManagedPolicyName("service-role/AWS_ConfigRole")],
    });
    suppress(
      role,
      "AwsSolutions-IAM4[Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWS_ConfigRole]",
      "AWS_ConfigRole is AWS's documented read-only policy for the configuration recorder; AWS updates it as Config supports new resource types.",
    );
    role.addToPolicy(
      new PolicyStatement({
        actions: ["s3:PutObject"],
        resources: [bucket.arnForObjects(deliveryPrefix)],
      }),
    );
    role.addToPolicy(
      new PolicyStatement({ actions: ["s3:GetBucketAcl"], resources: [bucket.bucketArn] }),
    );
    const bucketId = this.getLogicalId(bucket.node.defaultChild as CfnBucket);
    suppress(
      role,
      `AwsSolutions-IAM5[Resource::<${bucketId}.Arn>/${deliveryPrefix}]`,
      "AWS Config writes objects with generated names under AWSLogs/<account>/Config/ in its own bucket; the wildcard is limited to that prefix.",
    );

    const recorder = new CfnConfigurationRecorder(this, "Recorder", {
      name: "platform",
      roleArn: role.roleArn,
      recordingGroup: {
        allSupported: false,
        includeGlobalResourceTypes: false,
        resourceTypes: [...RECORDED_RESOURCE_TYPES],
        recordingStrategy: { useOnly: "INCLUSION_BY_RESOURCE_TYPES" },
      },
      recordingMode: { recordingFrequency: "CONTINUOUS" },
    });
    const delivery = new CfnDeliveryChannel(this, "Delivery", {
      name: "platform",
      s3BucketName: bucket.bucketName,
    });
    delivery.node.addDependency(recorder, bucket);

    const hub = new CfnHub(this, "Hub", {
      enableDefaultStandards: false,
      autoEnableControls: true,
      controlFindingGenerator: "SECURITY_CONTROL",
    });
    const standard = new CfnStandard(this, "FoundationalBestPractices", {
      standardsArn: `arn:${this.partition}:securityhub:${this.region}::${FSBP_STANDARD}`,
    });
    // Record resources before the standard starts its checks, as Security Hub recommends.
    standard.node.addDependency(hub, delivery);

    // Security Hub sends every new or updated finding as "Security Hub Findings - Imported",
    // and re-imports a failing control's finding at each check. Only its own control findings
    // match (GuardDuty and Inspector findings that it also imports have their own rules), and
    // only while they fail, are active and nobody has set their workflow status: setting it to
    // NOTIFIED or SUPPRESSED in the console stops the repeats.
    alertOnFindings(
      this,
      "FindingsToAlerts",
      "Failed HIGH and CRITICAL Security Hub controls to the alerts topic",
      {
        source: ["aws.securityhub"],
        detailType: ["Security Hub Findings - Imported"],
        detail: {
          findings: {
            ProductArn: [
              `arn:${this.partition}:securityhub:${this.region}::product/aws/securityhub`,
            ],
            Severity: { Label: [...ALERTED_SEVERITIES] },
            Compliance: { Status: ["FAILED"] },
            RecordState: ["ACTIVE"],
            Workflow: { Status: ["NEW"] },
          },
        },
      },
    );
  }
}
