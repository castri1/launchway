import { platformParameters, suppress } from "@launchway/cdk-patterns";
import type {
  DevopsAccount,
  Environment,
  PipelineCompute,
  PipelineComputeChoice,
} from "@launchway/config";
import { changeSetRoleArn, needsApproval, prepareRolePath } from "@launchway/config";
import type { DeployUnit } from "@launchway/platform-shared";
import { type CfnElement, CfnParameter, Duration, RemovalPolicy } from "aws-cdk-lib";
import { BuildSpec, type CfnProject, PipelineProject } from "aws-cdk-lib/aws-codebuild";
import {
  Artifact,
  ExecutionMode,
  GlobalVariables,
  type IAction,
  Pipeline,
  PipelineType,
} from "aws-cdk-lib/aws-codepipeline";
import {
  CodeBuildAction,
  CodeStarConnectionsSourceAction,
  ManualApprovalAction,
} from "aws-cdk-lib/aws-codepipeline-actions";
import { EventField, Rule, RuleTargetInput } from "aws-cdk-lib/aws-events";
import { SnsTopic } from "aws-cdk-lib/aws-events-targets";
import { type IRole, PolicyStatement, Role, ServicePrincipal } from "aws-cdk-lib/aws-iam";
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";
import { BlockPublicAccess, Bucket, BucketEncryption, ObjectOwnership } from "aws-cdk-lib/aws-s3";
import { type ITopic, Topic } from "aws-cdk-lib/aws-sns";
import type { Construct, IConstruct } from "constructs";
import {
  buildSpec,
  type DeployTarget,
  deploySpec,
  executeSpec,
  PREPARE_VARIABLES,
  prepareSpec,
  type StepCompute,
} from "./buildspecs.ts";
import { BUILD_COMPUTE, BUILD_IMAGE, microVmEnvironment } from "./compute.ts";
import { PipelinesStack } from "./stack.ts";

/**
 * The SSM parameter the devops account setup publishes with the GitHub connection's ARN. Keep in
 * step with `devopsParameters` in packages/accounts/src/devops.ts, which this app can't import
 * (projects never import other projects).
 */
export const GITHUB_CONNECTION_ARN_PARAMETER = "/platform/devops/github-connection-arn";

/** Days an artifact (source zip, build output) is kept. Approvals expire after 7 days. */
export const ARTIFACT_DAYS = 30;

/** The CDK bootstrap qualifier: every account is bootstrapped with CDK's default. */
export const BOOTSTRAP_QUALIFIER = "hnb659fds";

/** The pipeline's source action. The GitHub Action names it when it starts a run on a commit. */
export const SOURCE_ACTION = "Source";

/**
 * The actions of an environment's stage. Without approval it holds only `Deploy`; with approval,
 * `Prepare` (change sets), `Approve` (manual) and `Deploy` (executes the prepared change sets), in
 * that order. packages/release (codepipeline.ts) relies on these names.
 */
export const PREPARE_ACTION = "Prepare";
export const APPROVAL_ACTION = "Approve";
export const DEPLOY_ACTION = "Deploy";

/** The variable namespace of an environment's Prepare action, such as `Prepare-prod`. */
export function prepareNamespace(environment: string): string {
  return `${PREPARE_ACTION}-${environment}`;
}

/**
 * Lets a CodeBuild project assume only the given roles of the target account: its CDK bootstrap
 * roles, or (Prepare) the change-set role and the file publishing role.
 */
function allowAssume(
  project: PipelineProject,
  roleArns: string[],
  sid = "AssumeCdkBootstrapRolesOfTarget",
): void {
  project.addToRolePolicy(
    new PolicyStatement({ sid, actions: ["sts:AssumeRole"], resources: roleArns }),
  );
}

/** The stack ID and CloudFormation name of a unit's pipeline stack. */
export function pipelineStackName(unit: Pick<DeployUnit, "name">): string {
  return `pipeline-${unit.name}`;
}

/**
 * The ARNs of the CDK bootstrap roles in an account that a deploy may assume: the deploy role
 * (CloudFormation) and the file publishing role (file assets such as Lambda code). Not the image
 * publishing role (no unit has Docker image assets) nor the lookup role (synthesis makes no
 * lookups, and `cdk deploy` only tries it to read the deployed template, falling back to the
 * deploy role when it can't be assumed). The Deploy after an approval does get the lookup role
 * (lookupRoleArn): `cdk deploy --method=execute-change-set` fails without it.
 */
export function bootstrapRoleArns(account: string, region: string): string[] {
  return ["deploy-role", "file-publishing-role"].map(
    (role) =>
      `arn:aws:iam::${account}:role/cdk-${BOOTSTRAP_QUALIFIER}-${role}-${account}-${region}`,
  );
}

/** The CDK bootstrap lookup role of an account: read-only (ReadOnlyAccess, no KMS decrypt). */
export function lookupRoleArn(account: string, region: string): string {
  return `arn:aws:iam::${account}:role/cdk-${BOOTSTRAP_QUALIFIER}-lookup-role-${account}-${region}`;
}

/** A CodeBuild project name for a unit: only letters, digits, `-` and `_`. */
function projectName(unit: Pick<DeployUnit, "name">, suffix: string): string {
  return `pipeline-${unit.name.replace(/[^A-Za-z0-9_-]/g, "-")}-${suffix}`.slice(0, 255);
}

export interface UnitPipelineStackProps {
  readonly unit: DeployUnit;
  readonly devops: DevopsAccount;
  /** Where the pipeline deploys, in order. For the pipelines app, devops only. */
  readonly targets: readonly DeployTarget[];
  /**
   * The environments, in order, to place manual approvals with `needsApproval`. Empty for the
   * pipelines app, which deploys only to devops and has no approval.
   */
  readonly environments: readonly Environment[];
  /**
   * The compute of the Build action (`build`) and of every action that deploys to a target
   * (`deploy`: Deploy, and Prepare where an approval follows): the unit's own choice over the
   * repository's default (platform/config `pipelines.compute`). See compute.ts.
   */
  readonly compute: PipelineComputeChoice;
}

/**
 * One deploy unit's pipeline (design.md section 6): CodePipeline V2 named after the unit.
 *
 * Source (GitHub through CodeConnections, `main`, no automatic trigger) → Build (CodeBuild:
 * checks, synth, template checks) → one stage per target in order, each deploying the same build
 * output. The stage of an environment that needs approval runs Prepare (CloudFormation change
 * sets, summarized into output variables), Approve (manual, answered with `pnpm release:approve`)
 * and Deploy (executes exactly those change sets); any other stage runs only Deploy.
 *
 * Only the GitHub Action starts runs, pinned to the merged commit (CodePipeline also starts one
 * run, on the branch's latest commit, when it creates the pipeline). A newer run supersedes one
 * waiting to enter a stage (execution mode SUPERSEDED); a run waiting at an approval keeps its
 * stage until it is approved, rejected or times out (7 days). A failed run notifies the devops
 * alerts topic.
 *
 * Each pipeline has its own artifact bucket, which only its own roles can use: one unit's build
 * (which runs repository code and its dev dependencies) can't replace another pipeline's
 * artifacts, such as a build output waiting at a prod approval. Artifacts never leave the devops
 * account: the deploy actions run in CodeBuild here and assume the CDK bootstrap roles of the
 * target account, which publish the assets there. So the bucket uses S3-managed encryption and
 * needs no customer-managed KMS key.
 */
export class UnitPipelineStack extends PipelinesStack {
  readonly pipeline: Pipeline;
  readonly artifactBucket: Bucket;
  readonly buildProject: PipelineProject;
  /** The deploy project of each target, by target name. */
  readonly deployProjects: ReadonlyMap<string, PipelineProject>;
  /** The Prepare project of each target that needs approval, by target name. */
  readonly prepareProjects: ReadonlyMap<string, PipelineProject>;

  constructor(scope: Construct, props: UnitPipelineStackProps) {
    const { unit, devops, compute } = props;
    super(scope, {
      name: pipelineStackName(unit),
      devops,
      description: `pipeline of ${unit.name} (${unit.root})`,
    });

    // Read from SSM when the stack is deployed (CloudFormation parameters), never at synth.
    const connectionArn = this.ssmParameter("GitHubConnectionArn", GITHUB_CONNECTION_ARN_PARAMETER);
    const bucket = new Bucket(this, "ArtifactBucket", {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      objectOwnership: ObjectOwnership.BUCKET_OWNER_ENFORCED,
      // Kept if the stack is deleted (platform/pipelines/README.md, "Removing a deploy unit").
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: [
        {
          id: "expire-old-artifacts",
          expiration: Duration.days(ARTIFACT_DAYS),
          abortIncompleteMultipartUploadAfter: Duration.days(1),
        },
      ],
    });
    suppress(
      bucket,
      "AwsSolutions-S1",
      "Server access logs would add a second bucket and a log object per request; only this pipeline and its CodeBuild projects read and write here, and their runs are recorded by CodePipeline and CodeBuild.",
    );
    this.artifactBucket = bucket;
    const alerts = Topic.fromTopicArn(
      this,
      "Alerts",
      this.ssmParameter("AlertsTopicArn", platformParameters.alertsTopicArn),
    );

    const sourceOutput = new Artifact("Source");
    const source = new CodeStarConnectionsSourceAction({
      actionName: SOURCE_ACTION,
      connectionArn,
      owner: devops.github.owner,
      repo: devops.github.repo,
      branch: "main",
      output: sourceOutput,
      // No run on push: the GitHub Action starts each run on the merged commit.
      triggerOnPush: false,
    });

    // Every step prints its compute and where it was chosen (README.md, "Compute").
    const stepCompute = (step: StepCompute["step"]): StepCompute => {
      const own = unit.compute?.[step];
      if (own !== undefined && own !== compute[step]) {
        throw new Error(
          `${unit.name}: compute.${step} is ${compute[step]}, but the unit chose ${own}; pass the unit's choice over the default.`,
        );
      }
      return {
        step,
        compute: compute[step],
        packageJson: `${unit.root}/package.json`,
        chosenByUnit: own !== undefined,
      };
    };
    const deployCompute = stepCompute("deploy");

    this.buildProject = this.project(
      "Build",
      unit,
      "build",
      buildSpec(unit, stepCompute("build")),
      compute.build,
    );
    const buildOutput = new Artifact("Build");

    const stages: { stageName: string; actions: IAction[] }[] = [
      { stageName: "Source", actions: [source] },
      {
        stageName: "Build",
        actions: [
          new CodeBuildAction({
            actionName: "Build",
            project: this.buildProject,
            input: sourceOutput,
            outputs: [buildOutput],
          }),
        ],
      },
    ];

    const deployProjects = new Map<string, PipelineProject>();
    const prepareProjects = new Map<string, PipelineProject>();
    for (const target of props.targets) {
      const environment = props.environments.find((e) => e.name === target.name);
      const [deployRole, filePublishingRole] = bootstrapRoleArns(target.account, target.region) as [
        string,
        string,
      ];
      if (environment === undefined || !needsApproval(environment, props.environments)) {
        // Deploys straight away: synthesize nothing, deploy the build output's stacks.
        const project = this.project(
          `Deploy-${target.name}`,
          unit,
          `deploy-${target.name}`,
          deploySpec(target, deployCompute),
          compute.deploy,
        );
        allowAssume(project, [deployRole, filePublishingRole]);
        deployProjects.set(target.name, project);
        stages.push({
          stageName: target.name,
          actions: [
            new CodeBuildAction({ actionName: DEPLOY_ACTION, project, input: buildOutput }),
          ],
        });
        continue;
      }

      // Needs approval: one stage holds Prepare, Approve and Deploy, so no other run of this
      // pipeline can change the environment's stacks between the change sets being prepared
      // and executed (a run keeps a stage until it leaves it).
      const executionId = {
        PIPELINE_EXECUTION_ID: { value: GlobalVariables.executionId },
      };
      // Prepare runs before the approval, on the build's output: it gets the target account's
      // change-set role (create and read change sets, never execute them; platform/accounts)
      // and the file publishing role, never the deploy role. The change-set role trusts only
      // roles under this environment's Prepare path, so the role is made here with that path.
      const changeSetRole = changeSetRoleArn(target);
      const prepareRole = new Role(this, `Prepare-${target.name}Role`, {
        assumedBy: new ServicePrincipal("codebuild.amazonaws.com"),
        path: prepareRolePath(target.name),
        description: `${unit.name}: prepares the change sets of ${target.name} for approval.`,
      });
      const prepareProject = this.project(
        `Prepare-${target.name}`,
        unit,
        `prepare-${target.name}`,
        prepareSpec(target, changeSetRole, deployCompute),
        compute.deploy,
        prepareRole,
      );
      allowAssume(
        prepareProject,
        [changeSetRole, filePublishingRole],
        "AssumeChangeSetAndFilePublishingRolesOfTarget",
      );
      prepareProjects.set(target.name, prepareProject);
      const prepare = new CodeBuildAction({
        actionName: PREPARE_ACTION,
        project: prepareProject,
        input: buildOutput,
        environmentVariables: executionId,
        variablesNamespace: prepareNamespace(target.name),
        runOrder: 1,
      });
      const project = this.project(
        `Deploy-${target.name}`,
        unit,
        `deploy-${target.name}`,
        executeSpec(target, deployRole, deployCompute),
        compute.deploy,
      );
      // Executing a prepared change set needs the deploy role (the assets are published), and
      // the read-only lookup role: the CDK CLI's execute-change-set reads with it and fails
      // without it (first prod deploy, Dec 2026), even though CloudFormation succeeded.
      allowAssume(project, [deployRole, lookupRoleArn(target.account, target.region)]);
      deployProjects.set(target.name, project);
      stages.push({
        stageName: target.name,
        actions: [
          prepare,
          // No notification: approvals are answered in the terminal with `pnpm release:approve`,
          // which shows the prepared changes.
          new ManualApprovalAction({
            actionName: APPROVAL_ACTION,
            additionalInformation: `Deploy ${unit.name} at commit ${source.variables.commitId} to ${target.name}: ${prepare.variable(PREPARE_VARIABLES.totals)}. Review and answer with: pnpm release:approve ${source.variables.commitId} --env ${target.name}`,
            externalEntityLink: `https://github.com/${devops.github.owner}/${devops.github.repo}/commit/${source.variables.commitId}`,
            runOrder: 2,
          }),
          new CodeBuildAction({
            actionName: DEPLOY_ACTION,
            project,
            input: buildOutput,
            // The name and IDs of the change sets Prepare summarized: Deploy executes only those.
            environmentVariables: {
              ...executionId,
              CHANGE_SET: { value: prepare.variable(PREPARE_VARIABLES.changeSet) },
              CHANGE_SET_IDS: { value: prepare.variable(PREPARE_VARIABLES.changeSetIds) },
            },
            runOrder: 3,
          }),
        ],
      });
    }
    this.deployProjects = deployProjects;
    this.prepareProjects = prepareProjects;

    this.pipeline = new Pipeline(this, "Pipeline", {
      pipelineName: unit.name,
      pipelineType: PipelineType.V2,
      executionMode: ExecutionMode.SUPERSEDED,
      restartExecutionOnUpdate: false,
      artifactBucket: bucket,
      crossAccountKeys: false,
      // One role for the pipeline and its actions: start the CodeBuild projects, use the
      // connection, read and write artifacts.
      usePipelineRoleForActions: true,
      stages,
    });
    // AWS asks for both names of the permission (the action reference for CodeConnections
    // sources); CDK grants only `codestar-connections:UseConnection`.
    this.pipeline.role.addToPrincipalPolicy(
      new PolicyStatement({
        sid: "UseGitHubConnection",
        actions: ["codeconnections:UseConnection"],
        resources: [connectionArn],
      }),
    );

    this.alertOnFailure(alerts, unit);
    this.suppressFindings();
  }

  /** A CloudFormation parameter that CloudFormation fills from an SSM parameter at deploy time. */
  private ssmParameter(id: string, name: string): string {
    return new CfnParameter(this, id, {
      type: "AWS::SSM::Parameter::Value<String>",
      default: name,
      description: `From the SSM parameter ${name}.`,
    }).valueAsString;
  }

  /**
   * A CodeBuild project on the given compute, with a log group kept one month. `arm-small` is
   * built with aws-cdk-lib's types; a MicroVM size is the same project with its environment type,
   * compute type and image overridden (compute.ts), and no cache, which MicroVM requires
   * (CDK's default, `NO_CACHE`).
   */
  private project(
    id: string,
    unit: DeployUnit,
    suffix: string,
    spec: Record<string, unknown>,
    compute: PipelineCompute,
    role?: IRole,
  ): PipelineProject {
    const logGroup = new LogGroup(this, `${id}Logs`, {
      retention: RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const project = new PipelineProject(this, id, {
      projectName: projectName(unit, suffix),
      description: `${unit.name}: ${suffix}`,
      buildSpec: BuildSpec.fromObject(spec),
      environment: { buildImage: BUILD_IMAGE, computeType: BUILD_COMPUTE },
      timeout: Duration.hours(1),
      logging: { cloudWatch: { logGroup } },
      ...(role !== undefined ? { role } : {}),
    });
    const microVm = microVmEnvironment(compute);
    if (microVm !== undefined) {
      // aws-cdk-lib has no MicroVM types; CloudFormation takes these as strings.
      const cfn = project.node.defaultChild as CfnProject;
      cfn.addPropertyOverride("Environment.Type", microVm.type);
      cfn.addPropertyOverride("Environment.ComputeType", microVm.computeType);
      cfn.addPropertyOverride("Environment.Image", microVm.image);
    }
    return project;
  }

  /**
   * An EventBridge rule: a FAILED action of this pipeline (source, build or deploy) notifies the
   * devops alerts topic. Action events, not pipeline execution events: when a pipeline is updated
   * (a change to the pipelines app), CodePipeline lets the running actions finish and then fails
   * or cancels the executions in progress, which would alert although nothing broke; the deploy
   * workflow starts those runs again. Approval actions are left out: for them FAILED means a
   * person rejected the approval. Event shape:
   * https://docs.aws.amazon.com/codepipeline/latest/userguide/detect-state-changes-cloudwatch-events.html
   */
  private alertOnFailure(alerts: ITopic, unit: DeployUnit): void {
    new Rule(this, "FailedRule", {
      description: `Notifies the alerts topic when an action of the ${unit.name} pipeline fails.`,
      eventPattern: {
        source: ["aws.codepipeline"],
        detailType: ["CodePipeline Action Execution State Change"],
        resources: [this.pipeline.pipelineArn],
        detail: {
          state: ["FAILED"],
          type: { category: [{ "anything-but": ["Approval"] }] },
        },
      },
      targets: [
        new SnsTopic(alerts, {
          message: RuleTargetInput.fromText(
            `Pipeline ${unit.name}: action ${EventField.fromPath("$.detail.stage")}/${EventField.fromPath("$.detail.action")} failed (execution ${EventField.fromPath("$.detail.execution-id")}, ${EventField.time}). Open CodePipeline in the devops account to see its logs.`,
          ),
        }),
      ],
    });
  }

  /**
   * The cdk-nag findings these pipelines accept, each on the role or project that has it, for
   * exactly the resources and actions CDK's grants produce.
   */
  private suppressFindings(): void {
    const bucketId = this.getLogicalId(this.artifactBucket.node.defaultChild as CfnElement);
    const objects = `Resource::<${bucketId}.Arn>/*`;
    const bucketRead = ["s3:GetObject*", "s3:GetBucket*", "s3:List*"].map((a) => `Action::${a}`);
    const bucketWrite = ["s3:DeleteObject*", "s3:Abort*"].map((a) => `Action::${a}`);
    const artifactsReason =
      "CDK's grant on the artifact bucket: the objects of each run are created under generated keys, so access covers the bucket's objects; the bucket is this pipeline's own and holds only its artifacts.";
    const projects = [
      this.buildProject,
      ...this.prepareProjects.values(),
      ...this.deployProjects.values(),
    ];
    for (const project of projects) {
      const id = this.getLogicalId(project.node.defaultChild as CfnElement);
      const writes = project === this.buildProject;
      suppress(project.role as IConstruct, [
        {
          id: "AwsSolutions-IAM5",
          reason: artifactsReason,
          appliesTo: [objects, ...bucketRead, ...(writes ? bucketWrite : [])],
        },
        {
          id: "AwsSolutions-IAM5",
          reason:
            "CDK's default CodeBuild grants: the streams of the project's own log group and its own test report groups, whose names CodeBuild generates per build.",
          appliesTo: [
            `Resource::arn:<AWS::Partition>:logs:${this.region}:${this.account}:log-group:/aws/codebuild/<${id}>:*`,
            `Resource::arn:<AWS::Partition>:codebuild:${this.region}:${this.account}:report-group/<${id}>-*`,
          ],
        },
      ]);
      suppress(
        project,
        "AwsSolutions-CB4",
        "Build output is encrypted at rest in the artifact bucket with S3-managed keys and never leaves the devops account (deploys assume the target account's CDK roles); a customer-managed KMS key costs $1 a month and needs approval (AGENTS.md, hard rule 2).",
      );
    }
    suppress(this.pipeline.role, {
      id: "AwsSolutions-IAM5",
      reason: artifactsReason,
      appliesTo: [objects, ...bucketRead, ...bucketWrite],
    });
  }
}
