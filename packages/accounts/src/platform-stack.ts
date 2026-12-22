import { NODE_RUNTIME, SecureDefaults, suppress } from "@launchway/cdk-patterns";
import {
  AspectPriority,
  Aspects,
  CfnResource,
  CustomResourceProviderBase,
  RemovalPolicy,
  Stack,
  Tags,
} from "aws-cdk-lib";
import { CfnFunction } from "aws-cdk-lib/aws-lambda";
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";
import { StringParameter } from "aws-cdk-lib/aws-ssm";
import { AwsCustomResource } from "aws-cdk-lib/custom-resources";
import type { Construct } from "constructs";
import type { AccountTarget } from "./targets.ts";

export interface PlatformStackProps {
  readonly target: AccountTarget;
  /** The part of the setup, such as `baseline`: the stack is `platform-<part>` in CloudFormation. */
  readonly part: string;
  readonly description: string;
}

/**
 * One part of the account setup in one account. In CloudFormation it is named
 * `platform-<part>` (each account has its own namespace); in the CDK app and `cdk.out/` it is
 * `platform-<part>-<account>`. Termination protection is always on, and every resource is
 * tagged `domain=platform`, `project=accounts` and `environment=<account>`.
 */
export class PlatformStack extends Stack {
  readonly target: AccountTarget;

  constructor(scope: Construct, props: PlatformStackProps) {
    super(scope, `platform-${props.part}-${props.target.name}`, {
      stackName: `platform-${props.part}`,
      env: { account: props.target.account, region: props.target.region },
      terminationProtection: true,
      description: `Launchway account setup: ${props.description} (${props.target.name})`,
    });
    this.target = props.target;
    Tags.of(this).add("domain", "platform");
    Tags.of(this).add("project", "accounts");
    Tags.of(this).add("environment", props.target.name);
    Aspects.of(this).add(new SecureDefaults({ production: props.target.production }), {
      priority: AspectPriority.MUTATING,
    });
  }

  /** Publishes a `String` parameter that projects read during deployment. */
  publish(id: string, parameterName: string, value: string, description: string): StringParameter {
    return new StringParameter(this, id, { parameterName, stringValue: value, description });
  }

  /**
   * Gives the function of every custom resource provider CDK adds on its own (such as the one
   * behind `restrictDefaultSecurityGroup`) a log group kept one month. Those providers have no
   * logging option, so Lambda would create `/aws/lambda/<name>` itself and keep it forever.
   * The function's role (AWSLambdaBasicExecutionRole) may write to any log group. Call it after
   * the constructs that add them. `AwsCustomResource` takes a `logGroup` instead.
   */
  keepCustomResourceProviderLogs(): void {
    for (const provider of this.node.children) {
      if (!(provider instanceof CustomResourceProviderBase)) continue;
      for (const node of provider.node.findAll()) {
        if (!(node instanceof CfnResource) || node.cfnResourceType !== "AWS::Lambda::Function") {
          continue;
        }
        const logs = new LogGroup(this, `${provider.node.id.replace(/[^A-Za-z0-9]/g, "")}Logs`, {
          retention: RetentionDays.ONE_MONTH,
          removalPolicy: RemovalPolicy.DESTROY,
        });
        node.addPropertyOverride("LoggingConfig.LogGroup", logs.logGroupName);
      }
    }
  }

  /**
   * Adjusts the provider function that `AwsCustomResource` adds to the stack: ARM (Graviton,
   * cheaper) and the repository's Node.js runtime. Its code is plain JavaScript that uses the
   * SDK the Lambda runtime includes, so it runs on either. Call it after the custom resources.
   */
  tuneCustomResourceProvider(): void {
    const id = `AWS${AwsCustomResource.PROVIDER_FUNCTION_UUID.replace(/-/g, "")}`;
    const provider = this.node.tryFindChild(id);
    if (provider === undefined) {
      throw new Error(`${this.node.path}: no AwsCustomResource provider function to adjust.`);
    }
    for (const node of provider.node.findAll()) {
      if (node instanceof CfnFunction) {
        node.architectures = ["arm64"];
        node.runtime = NODE_RUNTIME.name;
      }
    }
    suppress(
      provider,
      "AwsSolutions-IAM4[Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole]",
      "CDK's AwsCustomResource provider runs only during deploys; the AWS managed policy lets it write its own logs and nothing else.",
    );
  }
}
