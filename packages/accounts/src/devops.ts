import { suppress } from "@launchway/cdk-patterns";
import type { GitHubRepository } from "@launchway/config";
import { Duration } from "aws-cdk-lib";
import { CfnConnection } from "aws-cdk-lib/aws-codeconnections";
import { FederatedPrincipal, OidcProviderNative, PolicyStatement, Role } from "aws-cdk-lib/aws-iam";
import type { Construct } from "constructs";
import { PlatformStack } from "./platform-stack.ts";
import type { AccountTarget } from "./targets.ts";

/**
 * SSM parameters published in the devops account, for the pipelines (platform/pipelines, which
 * keeps its own copy of the connection's parameter name: projects never import each other).
 */
export const devopsParameters = {
  githubConnectionArn: "/platform/devops/github-connection-arn",
  githubActionsRoleArn: "/platform/devops/github-actions-role-arn",
} as const;

export const GITHUB_OIDC_ISSUER = "token.actions.githubusercontent.com";
export const GITHUB_ACTIONS_ROLE_NAME = "platform-github-actions";
export const GITHUB_CONNECTION_NAME = "platform-github";

/**
 * What GitHub Actions may do: start a pipeline run pinned to a commit, and follow it. Nothing
 * else, in this account and region only (design.md section 6, "Security"). ListActionExecutions
 * lets the deploy workflow see which stages of a run succeeded: that the pipelines app deployed
 * even when updating its own pipeline ends that run as failed, which runs that update ended
 * without a failed action (it starts them again), and when a domain's infra has deployed to the
 * first environment (its projects start then).
 */
export const GITHUB_ACTIONS_PIPELINE_ACTIONS = [
  "codepipeline:StartPipelineExecution",
  "codepipeline:GetPipelineExecution",
  "codepipeline:GetPipelineState",
  "codepipeline:ListPipelineExecutions",
  "codepipeline:ListActionExecutions",
] as const;

/**
 * The OIDC `sub` claim of a workflow run on the repository's `main` branch: GitHub's immutable
 * form, `repo:<owner>@<id>/<repo>@<id>:ref:refs/heads/main`, when the IDs are configured, and
 * `repo:<owner>/<repo>:ref:refs/heads/main` otherwise.
 */
export function mainBranchSubject(github: GitHubRepository): string {
  const { owner, repo, ids } = github;
  const name = ids === undefined ? `${owner}/${repo}` : `${owner}@${ids.owner}/${repo}@${ids.repo}`;
  return `repo:${name}:ref:refs/heads/main`;
}

/**
 * What only the devops account has (design.md section 5, "What each account gets"):
 *
 * - GitHub's OIDC provider and a role that only workflow runs on this repository's `main`
 *   branch can assume. It may only start and follow the pipelines of this account and region
 *   (`GITHUB_ACTIONS_PIPELINE_ACTIONS`): no access to staging or prod, and no other AWS access.
 * - An AWS CodeConnections connection to GitHub, for the pipelines' source. It has no charge.
 *   AWS creates it as PENDING: after the first deploy, a person approves it in the console
 *   (Developer Tools > Settings > Connections > platform-github > Update pending connection)
 *   and installs the AWS Connector for GitHub app on the repository.
 *
 * The pipelines and their artifact buckets are in platform/pipelines. The buckets need no KMS key:
 * artifacts never leave this account, because the deploys run in CodeBuild here and assume the
 * target account's CDK bootstrap roles, which publish the assets there.
 */
export class DevopsStack extends PlatformStack {
  readonly githubActionsRole: Role;
  readonly connection: CfnConnection;

  constructor(scope: Construct, target: Extract<AccountTarget, { kind: "devops" }>) {
    super(scope, { target, part: "devops", description: "GitHub OIDC role and connection" });
    const { owner, repo } = target.settings.github;

    const provider = new OidcProviderNative(this, "GitHubOidc", {
      url: `https://${GITHUB_OIDC_ISSUER}`,
      clientIds: ["sts.amazonaws.com"],
    });
    this.githubActionsRole = new Role(this, "GitHubActionsRole", {
      roleName: GITHUB_ACTIONS_ROLE_NAME,
      description: `Assumed by GitHub Actions on ${owner}/${repo}, main branch only.`,
      maxSessionDuration: Duration.hours(1),
      assumedBy: new FederatedPrincipal(
        provider.oidcProviderArn,
        {
          StringEquals: {
            [`${GITHUB_OIDC_ISSUER}:aud`]: "sts.amazonaws.com",
            [`${GITHUB_OIDC_ISSUER}:sub`]: mainBranchSubject(target.settings.github),
          },
        },
        "sts:AssumeRoleWithWebIdentity",
      ),
    });

    this.githubActionsRole.addToPolicy(
      new PolicyStatement({
        sid: "StartAndFollowPipelines",
        actions: [...GITHUB_ACTIONS_PIPELINE_ACTIONS],
        resources: [this.formatArn({ service: "codepipeline", resource: "*" })],
      }),
    );
    suppress(
      this.githubActionsRole,
      "AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:codepipeline:" +
        `${target.region}:${target.account}:*]`,
      "Every pipeline in this account is a deploy unit's, named after the unit (platform/pipelines), and GitHub Actions starts whichever a merge affects; the account holds nothing else, and the actions only start and read runs.",
    );

    this.connection = new CfnConnection(this, "GitHubConnection", {
      connectionName: GITHUB_CONNECTION_NAME,
      providerType: "GitHub",
    });

    this.publish(
      "GitHubConnectionArnParameter",
      devopsParameters.githubConnectionArn,
      this.connection.attrConnectionArn,
      "ARN of the CodeConnections connection to GitHub. Approved by hand after the first deploy.",
    );
    this.publish(
      "GitHubActionsRoleArnParameter",
      devopsParameters.githubActionsRoleArn,
      this.githubActionsRole.roleArn,
      "ARN of the role GitHub Actions assumes from the main branch.",
    );
  }
}
