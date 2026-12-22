import { suppress } from "@launchway/cdk-patterns";
import { type Account, CHANGE_SET_ROLE_NAME, prepareRoleArnPattern } from "@launchway/config";
import { Duration } from "aws-cdk-lib";
import { AccountPrincipal, Effect, PolicyStatement, Role } from "aws-cdk-lib/aws-iam";
import type { Construct } from "constructs";
import { PlatformStack } from "./platform-stack.ts";
import type { EnvironmentTarget } from "./targets.ts";

/** The CDK bootstrap qualifier: every account is bootstrapped with CDK's default. */
export const BOOTSTRAP_QUALIFIER = "hnb659fds";

/**
 * Every action the role is allowed, and the only ones it can ever use: one Deny with `NotAction`
 * set to this list forbids everything else, whatever another policy attached later allows. No
 * `cloudformation:DeleteChangeSet`: Prepare never deletes a change set, so one unit's Prepare
 * can't remove another unit's pending change set and put its own under the same name.
 */
export const ALLOWED_ACTIONS = [
  "cloudformation:CreateChangeSet",
  "cloudformation:DescribeChangeSet",
  "cloudformation:DescribeStacks",
  "cloudformation:DescribeStackEvents",
  "cloudformation:GetTemplate",
  "cloudformation:GetTemplateSummary",
  "cloudformation:ListChangeSets",
  "iam:PassRole",
  "ssm:GetParameter",
  "ssm:GetParameters",
  "s3:GetObject",
] as const;

/**
 * Not denied, though the role's own policy doesn't grant it: decrypting through S3 only. The
 * assets bucket is encrypted with the account's AWS managed key for S3 (`aws/s3`), whose key
 * policy lets the account's principals use it through S3; if CloudFormation reads a change set's
 * template with the caller's credentials, that read needs it. A second Deny forbids it other than
 * through S3, and S3 reads are limited to the assets bucket.
 */
export const DECRYPT_THROUGH_S3 = "kms:Decrypt";

/** The account's CDK bootstrap names the role relies on. */
export function bootstrapNames(account: string, region: string) {
  return {
    cfnExecRoleArn: `arn:aws:iam::${account}:role/cdk-${BOOTSTRAP_QUALIFIER}-cfn-exec-role-${account}-${region}`,
    assetsBucket: `cdk-${BOOTSTRAP_QUALIFIER}-assets-${account}-${region}`,
    versionParameter: `/cdk-bootstrap/${BOOTSTRAP_QUALIFIER}/version`,
  };
}

/**
 * The change-set role of an environment account (platform/pipelines/README.md, "Approvals";
 * docs/decisions/0004-change-set-role.md). A pipeline's Prepare step, before the approval,
 * assumes it to create the change sets a person approves. It can only:
 *
 * - create and describe change sets, created with the account's CDK
 *   CloudFormation execution role (the role CloudFormation uses when the approved change set is
 *   executed later, by the deploy role);
 * - read stacks, their events and templates, and list their change sets;
 * - pass the CDK CloudFormation execution role, to CloudFormation only;
 * - read the CDK bootstrap version parameter (the CDK CLI checks it before publishing assets);
 * - read objects of the CDK assets bucket (the templates CloudFormation reads from TemplateURL).
 *
 * Anything else is denied explicitly (`NotAction`, ALLOWED_ACTIONS), whatever is attached later:
 * it can never execute or delete a change set, create, update or delete a stack, change
 * termination protection or a stack policy, continue or cancel an update, roll back, nor assume
 * another role. Only the devops account's Prepare roles
 * of this environment (path `/pipeline-prepare/<environment>/`) may assume it. IAM roles are free.
 */
export class ChangeSetsStack extends PlatformStack {
  readonly role: Role;

  constructor(scope: Construct, target: EnvironmentTarget, devops: Account) {
    super(scope, { target, part: "change-sets", description: "change-set role for approvals" });
    const { account, region } = target;
    const names = bootstrapNames(account, region);
    const stacks = `arn:aws:cloudformation:${region}:${account}:stack/*`;

    this.role = new Role(this, "ChangeSetRole", {
      roleName: CHANGE_SET_ROLE_NAME,
      description: `Assumed by the pipelines' Prepare step for ${target.name}: creates and reads change sets, never executes them.`,
      maxSessionDuration: Duration.hours(1),
      assumedBy: new AccountPrincipal(devops.account).withConditions({
        ArnLike: { "aws:PrincipalArn": prepareRoleArnPattern(devops.account, target.name) },
      }),
    });

    this.role.addToPolicy(
      new PolicyStatement({
        sid: "CreateLaunchwayChangeSets",
        actions: ["cloudformation:CreateChangeSet"],
        resources: [stacks],
        // Not limited by `cloudformation:ChangeSetName`: CloudFormation didn't supply it on the
        // first real Prepare (DescribeChangeSet was denied), so a condition on it refuses every
        // call. Deploy executes only the change set IDs Prepare summarized, so a change set of
        // another name can't be deployed.
        conditions: {
          StringEquals: { "cloudformation:RoleArn": names.cfnExecRoleArn },
        },
      }),
    );
    this.role.addToPolicy(
      new PolicyStatement({
        sid: "ReadLaunchwayChangeSets",
        actions: ["cloudformation:DescribeChangeSet"],
        resources: [stacks],
      }),
    );
    this.role.addToPolicy(
      new PolicyStatement({
        sid: "ReadStacks",
        actions: [
          "cloudformation:DescribeStacks",
          "cloudformation:DescribeStackEvents",
          "cloudformation:GetTemplate",
          "cloudformation:GetTemplateSummary",
          "cloudformation:ListChangeSets",
        ],
        resources: [stacks],
      }),
    );
    this.role.addToPolicy(
      new PolicyStatement({
        sid: "PassCdkExecutionRoleToCloudFormation",
        actions: ["iam:PassRole"],
        resources: [names.cfnExecRoleArn],
        conditions: { StringEquals: { "iam:PassedToService": "cloudformation.amazonaws.com" } },
      }),
    );
    this.role.addToPolicy(
      new PolicyStatement({
        sid: "ReadCdkBootstrapVersion",
        actions: ["ssm:GetParameter", "ssm:GetParameters"],
        resources: [`arn:aws:ssm:${region}:${account}:parameter${names.versionParameter}`],
      }),
    );
    this.role.addToPolicy(
      new PolicyStatement({
        sid: "ReadTemplatesFromCdkAssets",
        actions: ["s3:GetObject"],
        resources: [`arn:aws:s3:::${names.assetsBucket}/*`],
      }),
    );
    this.role.addToPolicy(
      new PolicyStatement({
        sid: "DenyEverythingElse",
        effect: Effect.DENY,
        notActions: [...ALLOWED_ACTIONS, DECRYPT_THROUGH_S3],
        resources: ["*"],
      }),
    );
    this.role.addToPolicy(
      new PolicyStatement({
        sid: "DecryptOnlyThroughS3",
        effect: Effect.DENY,
        actions: [DECRYPT_THROUGH_S3],
        resources: ["*"],
        conditions: { StringNotEquals: { "kms:ViaService": `s3.${region}.amazonaws.com` } },
      }),
    );

    suppress(this.role, [
      {
        id: "AwsSolutions-IAM5",
        reason:
          "Change sets are created for whichever stacks the pipelines deploy, named after each project, so the stack part of the ARN can't be listed; creating is limited to change sets made with the CDK execution role, and an explicit Deny (NotAction) forbids every other action, so the role can't execute or delete a change set or change any stack.",
        appliesTo: [`Resource::${stacks}`],
      },
      {
        id: "AwsSolutions-IAM5",
        reason:
          "Templates are uploaded to the CDK assets bucket under their content hash, so the object key can't be listed in advance; this is read-only access to that one bucket, which holds only CDK assets.",
        appliesTo: [`Resource::arn:aws:s3:::${names.assetsBucket}/*`],
      },
    ]);
  }
}
