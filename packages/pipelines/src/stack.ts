import { SecureDefaults } from "@launchway/cdk-patterns";
import type { Account } from "@launchway/config";
import { AspectPriority, Aspects, Stack, Tags } from "aws-cdk-lib";
import type { Construct } from "constructs";

export interface PipelinesStackProps {
  /** The stack's name, in the CDK app and in CloudFormation: `pipeline-<unit>`. */
  readonly name: string;
  /** The devops account, where every stack of this app is deployed. */
  readonly devops: Account;
  readonly description: string;
}

/**
 * A stack of the pipelines app, always in the devops account. Its name is the same in the CDK
 * app and in CloudFormation. Termination protection is on, and every resource is tagged
 * `domain=platform`, `project=pipelines` and `environment=devops`. The devops account is
 * treated like production (it can deploy to prod).
 */
export class PipelinesStack extends Stack {
  constructor(scope: Construct, props: PipelinesStackProps) {
    super(scope, props.name, {
      stackName: props.name,
      env: { account: props.devops.account, region: props.devops.region },
      terminationProtection: true,
      description: `Launchway pipelines: ${props.description}`,
    });
    Tags.of(this).add("domain", "platform");
    Tags.of(this).add("project", "pipelines");
    Tags.of(this).add("environment", "devops");
    Aspects.of(this).add(new SecureDefaults({ production: true }), {
      priority: AspectPriority.MUTATING,
    });
  }
}
