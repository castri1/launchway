import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PipelineCompute } from "@launchway/config";
import { changeSetRoleArn } from "@launchway/config";
import type { DeployUnit } from "@launchway/platform-shared";
import { App } from "aws-cdk-lib";
import { afterAll, describe, expect, it } from "vitest";
import {
  AWS_CLI_CHECK,
  computeVariables,
  deploySpec,
  FAILURE_HINT,
  IMAGE_TOOLS,
  STEP_INFO_COMMANDS,
} from "./buildspecs.ts";
import { computeAlternatives, MICROVM_IMAGE } from "./compute.ts";
import { bootstrapRoleArns, lookupRoleArn, UnitPipelineStack } from "./pipeline.ts";
import {
  actionsOf,
  devops,
  only,
  type Resource,
  resources,
  roleStatements,
  type Synthesized,
  synth,
  type Template,
  threeEnvironments,
  units,
} from "./test-helpers.ts";

interface Action {
  Name: string;
  ActionTypeId: { Category: string; Provider: string };
  Configuration?: Record<string, unknown>;
  RunOrder?: number;
  Namespace?: string;
  InputArtifacts?: { Name: string }[];
  OutputArtifacts?: { Name: string }[];
}

interface Stage {
  Name: string;
  Actions: Action[];
}

/** The action names of each stage, in order. */
function actionsOfStages(stages: Stage[]): Record<string, string[]> {
  return Object.fromEntries(stages.map((s) => [s.Name, s.Actions.map((a) => a.Name)]));
}

const synthesized: Synthesized = synth();
const templates = synthesized.templates;

function template(name: string): Template {
  const found = templates.get(name);
  if (found === undefined) throw new Error(`no stack ${name}; have ${[...templates.keys()]}`);
  return found;
}

function pipelineOf(name: string): Record<string, unknown> {
  return only(template(name), "AWS::CodePipeline::Pipeline").Properties ?? {};
}

function stagesOf(name: string): Stage[] {
  return pipelineOf(name).Stages as Stage[];
}

/** A resource's properties, or none. */
function propsOf(resource: Resource | undefined): Record<string, unknown> {
  return resource?.Properties ?? {};
}

/** The logical ID of the CodeBuild project a pipeline action starts (default: Deploy or Build). */
function projectIdOf(stage: Stage, actionName?: string): string {
  const action = stage.Actions.find(
    (a) =>
      a.ActionTypeId.Provider === "CodeBuild" &&
      (actionName === undefined ? a.Name !== "Prepare" : a.Name === actionName),
  );
  const configuration: Record<string, unknown> = action?.Configuration ?? {};
  return (configuration.ProjectName as { Ref: string }).Ref;
}

/** The buildspec of the CodeBuild project a stage's action starts. */
function buildSpecOf(t: Template, stage: Stage, actionName?: string): BuildSpecJson {
  return JSON.parse(
    (propsOf(t.Resources[projectIdOf(stage, actionName)]).Source as { BuildSpec: string })
      .BuildSpec,
  ) as BuildSpecJson;
}

interface BuildSpecJson {
  env: { variables: Record<string, string>; "exported-variables"?: string[] };
  phases: Record<string, { commands: string[]; finally?: string[] }>;
}

function commandsOf(spec: BuildSpecJson): string[] {
  return Object.values(spec.phases).flatMap((p) => p.commands);
}

/** The logical ID of a CodeBuild project's service role. */
function roleIdOf(t: Template, projectId: string): string {
  const role = propsOf(t.Resources[projectId]).ServiceRole as { "Fn::GetAtt": string[] };
  return role["Fn::GetAtt"][0] as string;
}

describe("stacks", () => {
  it("has one pipeline stack per deploy unit, named after the unit, and nothing else", () => {
    expect([...templates.keys()].sort()).toEqual([
      "pipeline-invoice-worker-infra",
      "pipeline-orders-infra",
      "pipeline-platform-pipelines",
    ]);
    for (const unit of ["invoice-worker-infra", "orders-infra", "platform-pipelines"]) {
      expect(pipelineOf(`pipeline-${unit}`).Name).toBe(unit);
    }
  });

  it("finds the units in the repository layout", () => {
    const root = mkdtempSync(path.join(tmpdir(), "pipelines-repo-"));
    try {
      const pkg = (folder: string, name: string) => {
        mkdirSync(path.join(root, folder), { recursive: true });
        writeFileSync(path.join(root, folder, "package.json"), JSON.stringify({ nx: { name } }));
      };
      pkg("domains/billing/projects/invoices/infra", "invoices-infra");
      pkg("domains/billing/infra", "billing-infra");
      pkg("sites/backoffice", "backoffice-site");
      pkg("platform/pipelines", "platform-pipelines");
      const { templates: found } = synth({ repoRoot: root, units: undefined });
      expect([...found.keys()].sort()).toEqual([
        "pipeline-backoffice-site",
        "pipeline-billing-infra",
        "pipeline-invoices-infra",
        "pipeline-platform-pipelines",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("deploys every stack to the devops account, tagged as the platform's pipelines", () => {
    for (const [name, t] of templates) {
      for (const [id, resource] of resources(t, "AWS::CodePipeline::Pipeline")) {
        const tags = resource.Properties?.Tags as { Key: string; Value: string }[];
        expect(tags, `${name}/${id}`).toEqual(
          expect.arrayContaining([
            { Key: "domain", Value: "platform" },
            { Key: "project", Value: "pipelines" },
            { Key: "environment", Value: "devops" },
          ]),
        );
      }
    }
  });

  it("deploys the pipelines app's own pipeline last, and the others independently", () => {
    const deps = synthesized.dependencies;
    expect(deps.get("pipeline-orders-infra")).toEqual([]);
    expect(deps.get("pipeline-platform-pipelines")?.sort()).toEqual([
      "pipeline-invoice-worker-infra",
      "pipeline-orders-infra",
    ]);
  });

  it("creates no customer-managed KMS key", () => {
    for (const t of templates.values()) {
      expect(resources(t, "AWS::KMS::Key")).toEqual([]);
    }
  });
});

describe("artifact bucket", () => {
  it("is the pipeline's own: one per pipeline stack, used as the pipeline's artifact store", () => {
    for (const [name, t] of templates) {
      const [[bucketId]] = resources(t, "AWS::S3::Bucket") as [[string, Resource]];
      expect(resources(t, "AWS::S3::Bucket"), name).toHaveLength(1);
      expect(only(t, "AWS::CodePipeline::Pipeline").Properties?.ArtifactStore, name).toEqual({
        Type: "S3",
        Location: { Ref: bucketId },
      });
    }
  });

  it("is private, S3-encrypted, expires old artifacts and is kept when the stack is deleted", () => {
    const t = template("pipeline-orders-infra");
    const [[, resource]] = resources(t, "AWS::S3::Bucket") as [[string, Resource]];
    const bucket = resource.Properties ?? {};
    expect(bucket.BucketEncryption).toEqual({
      ServerSideEncryptionConfiguration: [
        { ServerSideEncryptionByDefault: { SSEAlgorithm: "AES256" } },
      ],
    });
    expect(bucket.PublicAccessBlockConfiguration).toEqual({
      BlockPublicAcls: true,
      BlockPublicPolicy: true,
      IgnorePublicAcls: true,
      RestrictPublicBuckets: true,
    });
    expect(bucket.LifecycleConfiguration).toEqual({
      Rules: [
        {
          Id: "expire-old-artifacts",
          Status: "Enabled",
          ExpirationInDays: 30,
          AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 },
        },
      ],
    });
    expect((resource as Resource & { DeletionPolicy?: string }).DeletionPolicy).toBe("Retain");
  });

  it("refuses requests without TLS", () => {
    const policy = only(template("pipeline-orders-infra"), "AWS::S3::BucketPolicy").Properties;
    expect(JSON.stringify(policy)).toContain('"aws:SecureTransport":"false"');
  });

  it("only this stack's roles get access to it: no other bucket, no wildcard bucket", () => {
    for (const [name, t] of templates) {
      const [[bucketId]] = resources(t, "AWS::S3::Bucket") as [[string, Resource]];
      for (const [id, policy] of resources(t, "AWS::IAM::Policy")) {
        const document = policy.Properties?.PolicyDocument as
          | { Statement: { Action: unknown; Resource: unknown }[] }
          | undefined;
        const statements = document?.Statement ?? [];
        for (const statement of statements) {
          const actions = [statement.Action].flat() as string[];
          if (!actions.some((a) => a.startsWith("s3:"))) continue;
          const text = JSON.stringify(statement.Resource);
          expect(text, `${name}/${id}`).toContain(`"${bucketId}"`);
          expect(text, `${name}/${id}`).not.toMatch(/arn:[^"]*:s3:::/);
        }
      }
    }
  });

  it("reads no artifact bucket name from SSM: there is no shared bucket", () => {
    for (const t of templates.values()) {
      expect(Object.keys(t.Parameters ?? {})).not.toContain("ArtifactBucketName");
      expect(JSON.stringify(t)).not.toContain("/platform/pipelines/artifact-bucket-name");
    }
  });
});

describe("pipeline", () => {
  it("is V2, SUPERSEDED, and does not restart on update", () => {
    const p = pipelineOf("pipeline-orders-infra");
    expect(p.PipelineType).toBe("V2");
    expect(p.ExecutionMode).toBe("SUPERSEDED");
    expect(p.RestartExecutionOnUpdate).toBe(false);
  });

  it("has no automatic trigger: no pipeline triggers and DetectChanges off", () => {
    for (const name of ["pipeline-orders-infra", "pipeline-platform-pipelines"]) {
      const p = pipelineOf(name);
      expect(p.Triggers ?? []).toEqual([]);
      const source = stagesOf(name)[0];
      expect(source?.Name).toBe("Source");
      expect(source?.Actions).toHaveLength(1);
      expect(source?.Actions[0]?.Name).toBe("Source");
      expect(source?.Actions[0]?.ActionTypeId.Provider).toBe("CodeStarSourceConnection");
      expect(source?.Actions[0]?.Configuration).toEqual({
        ConnectionArn: { Ref: "GitHubConnectionArn" },
        FullRepositoryId: `${devops.github.owner}/${devops.github.repo}`,
        BranchName: "main",
        DetectChanges: false,
      });
    }
  });

  it("reads the connection ARN and the alerts topic from SSM at deploy time", () => {
    const parameters = template("pipeline-orders-infra").Parameters ?? {};
    expect(parameters.GitHubConnectionArn?.Default).toBe("/platform/devops/github-connection-arn");
    expect(parameters.AlertsTopicArn?.Default).toBe("/platform/alerts/topic-arn");
  });

  it("lets the pipeline use the connection under both IAM prefixes", () => {
    const t = template("pipeline-orders-infra");
    const pipeline = only(t, "AWS::CodePipeline::Pipeline").Properties ?? {};
    const roleId = (pipeline.RoleArn as { "Fn::GetAtt": string[] })["Fn::GetAtt"][0] as string;
    const statements = roleStatements(t, roleId);
    for (const action of ["codestar-connections:UseConnection", "codeconnections:UseConnection"]) {
      const statement = statements.find((s) => actionsOf(s).includes(action));
      expect(statement?.Resource, action).toEqual({ Ref: "GitHubConnectionArn" });
    }
  });

  it("builds once, then deploys to every environment in config order, with approvals where needed", () => {
    const stages = stagesOf("pipeline-orders-infra");
    expect(stages.map((s) => s.Name)).toEqual(["Source", "Build", "dev", "staging", "prod"]);
    expect(stages.filter((s) => s.Actions.some((a) => a.Name === "Build"))).toHaveLength(1);
    // staging has approvalBefore, prod is the last environment: Prepare, Approve, Deploy.
    expect(actionsOfStages(stages)).toEqual({
      Source: ["Source"],
      Build: ["Build"],
      dev: ["Deploy"],
      staging: ["Prepare", "Approve", "Deploy"],
      prod: ["Prepare", "Approve", "Deploy"],
    });
  });

  it("approves only before the last environment when no environment asks for more", () => {
    const [dev, , prod] = threeEnvironments;
    const { templates: two } = synth({
      environments: [dev, prod].filter((e) => e !== undefined),
    });
    const p = only(two.get("pipeline-orders-infra") as Template, "AWS::CodePipeline::Pipeline");
    expect(actionsOfStages(propsOf(p).Stages as Stage[])).toEqual({
      Source: ["Source"],
      Build: ["Build"],
      dev: ["Deploy"],
      prod: ["Prepare", "Approve", "Deploy"],
    });
  });

  it("stops before the first environment whose account is still a placeholder, and never trusts it", () => {
    const [dev, staging, prod] = threeEnvironments;
    if (!dev || !staging || !prod) throw new Error("three environments expected");
    const { templates: partial } = synth({
      environments: [dev, { ...staging, account: "333333333333" }, prod],
    });
    const template = partial.get("pipeline-orders-infra") as Template;
    const p = only(template, "AWS::CodePipeline::Pipeline");
    // Not staging, and not prod after it either: a change never skips an environment.
    // No approval: dev is not the last environment of the config.
    expect((propsOf(p).Stages as Stage[]).map((s) => s.Name)).toEqual(["Source", "Build", "dev"]);
    const text = JSON.stringify(template);
    expect(text).not.toContain("333333333333");
    expect(text).not.toContain(prod.account);
    expect(text).toContain(dev.account);
  });

  it("with only the first environment real, deploys there without an approval", () => {
    const [dev, , prod] = threeEnvironments;
    if (!dev || !prod) throw new Error("three environments expected");
    const { templates: partial } = synth({
      environments: [dev, { ...prod, account: "333333333333" }],
    });
    const p = only(partial.get("pipeline-orders-infra") as Template, "AWS::CodePipeline::Pipeline");
    expect((propsOf(p).Stages as Stage[]).map((s) => s.Name)).toEqual(["Source", "Build", "dev"]);
  });

  it("stops before an environment that needs approval until its account has the change-set role, and says what to run", () => {
    const [dev, staging, prod] = threeEnvironments;
    if (!dev || !staging || !prod) throw new Error("three environments expected");
    const warnings: string[] = [];
    const { templates: partial } = synth({
      environments: [dev, staging, { ...prod, accountSetupVersion: undefined }],
      warn: (message) => warnings.push(message),
    });
    const template = partial.get("pipeline-orders-infra") as Template;
    const p = only(template, "AWS::CodePipeline::Pipeline");
    expect((propsOf(p).Stages as Stage[]).map((s) => s.Name)).toEqual([
      "Source",
      "Build",
      "dev",
      "staging",
    ]);
    // No role of the pipeline reaches prod: neither the deploy role nor a missing change-set role.
    expect(JSON.stringify(template)).not.toContain(prod.account);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("Pipelines stop before prod.");
    expect(warnings[0]).toContain("run pnpm account:deploy prod first");
    expect(warnings[0]).toContain("accountSetupVersion: 1");

    // An earlier environment with approvalBefore holds back every later one.
    const held: string[] = [];
    const { templates: early } = synth({
      environments: [dev, { ...staging, accountSetupVersion: 0 }, prod],
      warn: (message) => held.push(message),
    });
    const e = only(early.get("pipeline-orders-infra") as Template, "AWS::CodePipeline::Pipeline");
    expect((propsOf(e).Stages as Stage[]).map((s) => s.Name)).toEqual(["Source", "Build", "dev"]);
    expect(held[0]).toContain("pnpm account:deploy staging");
  });

  it("warns about nothing when every environment that needs approval has the change-set role", () => {
    const warnings: string[] = [];
    synth({ warn: (message) => warnings.push(message) });
    expect(warnings).toEqual([]);
    // Nor for a placeholder account: that environment doesn't exist yet.
    const [dev, staging] = threeEnvironments;
    if (!dev || !staging) throw new Error("three environments expected");
    synth({
      environments: [dev, { ...staging, account: "333333333333", accountSetupVersion: undefined }],
      warn: (message) => warnings.push(message),
    });
    expect(warnings).toEqual([]);
  });

  it("asks for approval without a notification: approvals are answered with release:approve", () => {
    const approvals = stagesOf("pipeline-orders-infra").flatMap((s) =>
      s.Actions.filter((a) => a.ActionTypeId.Category === "Approval").map((a) => ({ s, a })),
    );
    expect(approvals.map(({ s }) => s.Name)).toEqual(["staging", "prod"]);
    for (const { a } of approvals) {
      expect(a.Name).toBe("Approve");
      expect(a.ActionTypeId).toEqual(expect.objectContaining({ Provider: "Manual" }));
      expect(a.Configuration).not.toHaveProperty("NotificationArn");
      expect(JSON.stringify(a.Configuration?.CustomData)).toContain("pnpm release:approve");
    }
    // Nothing publishes to the alerts topic but the failure rule.
    const t = template("pipeline-orders-infra");
    const pipeline = only(t, "AWS::CodePipeline::Pipeline").Properties ?? {};
    const roleId = (pipeline.RoleArn as { "Fn::GetAtt": string[] })["Fn::GetAtt"][0] as string;
    expect(roleStatements(t, roleId).flatMap(actionsOf)).not.toContain("sns:Publish");
  });

  it("prepares, approves and deploys in one stage, in that order, with the execution ID", () => {
    const prod = stagesOf("pipeline-orders-infra").find((s) => s.Name === "prod") as Stage;
    const [prepare, approve, deploy] = prod.Actions as [Action, Action, Action];
    expect([prepare.RunOrder, approve.RunOrder, deploy.RunOrder]).toEqual([1, 2, 3]);
    expect(prepare.Namespace).toBe("Prepare-prod");
    const executionId = {
      name: "PIPELINE_EXECUTION_ID",
      type: "PLAINTEXT",
      value: "#{codepipeline.PipelineExecutionId}",
    };
    expect(JSON.parse(prepare.Configuration?.EnvironmentVariables as string)).toEqual([
      executionId,
    ]);
    // Deploy gets the change set name and the IDs Prepare summarized, from Prepare's variables.
    expect(JSON.parse(deploy.Configuration?.EnvironmentVariables as string)).toEqual([
      executionId,
      { name: "CHANGE_SET", type: "PLAINTEXT", value: "#{Prepare-prod.CHANGE_SET}" },
      { name: "CHANGE_SET_IDS", type: "PLAINTEXT", value: "#{Prepare-prod.CHANGE_SET_IDS}" },
    ]);
    // The unresolved configuration value stays far below CodePipeline's 1,000 characters.
    expect(String(deploy.Configuration?.EnvironmentVariables ?? "").length).toBeLessThan(1000);
    // The approval says what will change, from Prepare's output variable.
    expect(JSON.stringify(approve.Configuration?.CustomData)).toContain(
      "#{Prepare-prod.CHANGE_TOTALS}",
    );
    // Prepare has no output artifact: its result is in output variables and CloudFormation.
    expect(prepare.OutputArtifacts ?? []).toEqual([]);
  });

  it("deploys the same build output in every environment", () => {
    const stages = stagesOf("pipeline-orders-infra");
    const build = stages.find((s) => s.Name === "Build")?.Actions[0] as unknown as {
      OutputArtifacts: { Name: string }[];
    };
    const output = build.OutputArtifacts[0]?.Name;
    for (const env of threeEnvironments) {
      const stage = stages.find((s) => s.Name === env.name) as Stage;
      for (const action of stage.Actions.filter((a) => a.ActionTypeId.Provider === "CodeBuild")) {
        expect(action.InputArtifacts, `${env.name}/${action.Name}`).toEqual([{ Name: output }]);
      }
    }
  });

  it("notifies the alerts topic when an action of this pipeline fails, but not for a rejected approval or an update-cancelled run", () => {
    const rule = only(template("pipeline-orders-infra"), "AWS::Events::Rule").Properties ?? {};
    const pipelineId = resources(
      template("pipeline-orders-infra"),
      "AWS::CodePipeline::Pipeline",
    )[0]?.[0];
    expect(rule.EventPattern).toEqual({
      source: ["aws.codepipeline"],
      "detail-type": ["CodePipeline Action Execution State Change"],
      resources: [expect.objectContaining({ "Fn::Join": expect.anything() })],
      detail: { state: ["FAILED"], type: { category: [{ "anything-but": ["Approval"] }] } },
    });
    expect(JSON.stringify(rule.EventPattern)).toContain(`"Ref":"${pipelineId}"`);
    const targets = rule.Targets as { Arn: unknown }[];
    expect(targets.map((t) => t.Arn)).toEqual([{ Ref: "AlertsTopicArn" }]);
  });
});

describe("CodeBuild projects", () => {
  const t = template("pipeline-orders-infra");

  it("build on ARM Linux small with Amazon Linux 2023, deploy and prepare on the smallest MicroVM, and keep their logs one month", () => {
    const projects = resources(t, "AWS::CodeBuild::Project");
    // Build, a Deploy per environment and a Prepare per environment that needs approval.
    expect(projects).toHaveLength(1 + threeEnvironments.length + 2);
    const buildId = projectIdOf(
      stagesOf("pipeline-orders-infra").find((s) => s.Name === "Build") as Stage,
    );
    for (const [id, project] of projects) {
      const properties = project.Properties ?? {};
      const environment = properties.Environment as Record<string, unknown>;
      if (id === buildId) {
        expect(environment.Type, id).toBe("ARM_CONTAINER");
        expect(environment.ComputeType, id).toBe("BUILD_GENERAL1_SMALL");
        expect(environment.Image, id).toBe("aws/codebuild/amazonlinux-aarch64-standard:4.0");
      } else {
        expect(environment.Type, id).toBe("ARM_LAMBDA_MICROVM");
        expect(environment.ComputeType, id).toBe("BUILD_MICROVM_BASE_512MB");
        expect(environment.Image, id).toBe(
          "aws/codebuild/amazonlinux-aarch64-lambda-microvm-standard:nodejs26",
        );
      }
      expect(environment.PrivilegedMode).toBe(false);
      const logs = (properties.LogsConfig as { CloudWatchLogs: { GroupName: { Ref: string } } })
        .CloudWatchLogs.GroupName.Ref;
      expect(t.Resources[logs]?.Properties?.RetentionInDays).toBe(30);
    }
  });

  /** The sts statements of the role of a stage's action's project. */
  function stsOf(stage: Stage, actionName?: string) {
    const statements = roleStatements(t, roleIdOf(t, projectIdOf(stage, actionName)));
    // Nothing else outside S3 artifacts, logs and the project's own reports.
    for (const statement of statements) {
      for (const action of actionsOf(statement)) {
        expect(action).toMatch(/^(sts:AssumeRole|s3:(Get|List)|logs:|codebuild:)/);
      }
      expect(statement.Resource).not.toBe("*");
    }
    return statements.filter((s) => actionsOf(s).some((a) => a.startsWith("sts:")));
  }

  it("let each environment's deploy assume only that account's CDK bootstrap roles", () => {
    for (const env of threeEnvironments) {
      const stage = stagesOf("pipeline-orders-infra").find((s) => s.Name === env.name) as Stage;
      const [deployRole, filePublishingRole] = bootstrapRoleArns(env.account, env.region);
      const approved = stage.Actions.some((a) => a.Name === "Approve");
      // After an approval, Deploy only executes change sets: the deploy role is enough.
      expect(stsOf(stage)).toEqual([
        {
          Sid: "AssumeCdkBootstrapRolesOfTarget",
          Effect: "Allow",
          Action: "sts:AssumeRole",
          Resource: approved
            ? [deployRole, lookupRoleArn(env.account, env.region)]
            : [deployRole, filePublishingRole],
        },
      ]);
      expect(deployRole).toBe(
        `arn:aws:iam::${env.account}:role/cdk-hnb659fds-deploy-role-${env.account}-${env.region}`,
      );
      expect(filePublishingRole).toBe(
        `arn:aws:iam::${env.account}:role/cdk-hnb659fds-file-publishing-role-${env.account}-${env.region}`,
      );
    }
  });

  it("let each Prepare assume only its environment account's change-set and file publishing roles, never the deploy role", () => {
    for (const name of ["staging", "prod"]) {
      const env = threeEnvironments.find((e) => e.name === name) as (typeof threeEnvironments)[0];
      const stage = stagesOf("pipeline-orders-infra").find((s) => s.Name === name) as Stage;
      const [deployRole, filePublishingRole] = bootstrapRoleArns(env.account, env.region);
      expect(stsOf(stage, "Prepare")).toEqual([
        {
          Sid: "AssumeChangeSetAndFilePublishingRolesOfTarget",
          Effect: "Allow",
          Action: "sts:AssumeRole",
          Resource: [`arn:aws:iam::${env.account}:role/platform-change-sets`, filePublishingRole],
        },
      ]);
      const text = JSON.stringify(stsOf(stage, "Prepare"));
      expect(text).not.toContain(deployRole as string);
      expect(text).not.toContain("deploy-role");
      // Not another environment's account.
      for (const other of threeEnvironments.filter((e) => e.name !== name)) {
        expect(text).not.toContain(other.account);
      }
    }
  });

  it("put each Prepare role under its environment's path, which the change-set role trusts", () => {
    for (const name of ["staging", "prod"]) {
      const stage = stagesOf("pipeline-orders-infra").find((s) => s.Name === name) as Stage;
      const role = t.Resources[roleIdOf(t, projectIdOf(stage, "Prepare"))] as Resource;
      expect(role.Type).toBe("AWS::IAM::Role");
      expect(propsOf(role).Path).toBe(`/pipeline-prepare/${name}/`);
      expect(propsOf(role).AssumeRolePolicyDocument).toEqual({
        Version: "2012-10-17",
        Statement: [
          {
            Action: "sts:AssumeRole",
            Effect: "Allow",
            Principal: { Service: "codebuild.amazonaws.com" },
          },
        ],
      });
    }
    // No other role of the pipeline is under a Prepare path.
    const paths = resources(t, "AWS::IAM::Role")
      .map(([, r]) => propsOf(r).Path)
      .filter((p) => p !== undefined);
    expect(paths.sort()).toEqual(["/pipeline-prepare/prod/", "/pipeline-prepare/staging/"]);
  });

  it("prepare change sets named after the execution and attempt, then summarize them into output variables", () => {
    const prod = threeEnvironments[2] as (typeof threeEnvironments)[0];
    const stage = stagesOf("pipeline-orders-infra").find((s) => s.Name === "prod") as Stage;
    const spec = buildSpecOf(t, stage, "Prepare");
    expect(spec.env.variables).toEqual(
      expect.objectContaining({
        TARGET_NAME: "prod",
        TARGET_ACCOUNT: prod.account,
        TARGET_REGION: prod.region,
        CHANGE_SET_ROLE_ARN: changeSetRoleArn(prod),
      }),
    );
    expect(spec.env.variables).not.toHaveProperty("DEPLOY_ROLE_ARN");
    expect(spec.env["exported-variables"]).toEqual([
      "CHANGE_SET",
      "CHANGE_SET_IDS",
      "CHANGE_TOTALS",
      "CHANGE_SUMMARY",
    ]);
    const commands = commandsOf(spec);
    expect(commands).toEqual(
      expect.arrayContaining([
        'CHANGE_SET="$(node change-sets.ts name "$PIPELINE_EXECUTION_ID" "$CODEBUILD_BUILD_NUMBER")"',
        'node change-sets.ts prepare cdk.out "$TARGET_ACCOUNT" "$TARGET_REGION" "$CHANGE_SET" aws-cdk/bin/cdk',
        'node change-sets.ts summarize cdk.out "$TARGET_ACCOUNT" "$TARGET_REGION" "$CHANGE_SET" /tmp/change-summary',
        'CHANGE_SET_IDS="$(cat /tmp/change-summary/ids.txt)"',
        "export CHANGE_TOTALS CHANGE_SUMMARY CHANGE_SET_IDS",
      ]),
    );
    // Prepare before summarize.
    expect(commands.findIndex((c) => c.includes("change-sets.ts prepare"))).toBeLessThan(
      commands.findIndex((c) => c.includes("change-sets.ts summarize")),
    );
    // Nothing is deployed while preparing: no `cdk deploy` at all.
    expect(commands.join("\n")).not.toMatch(/cdk deploy|--method=/);
  });

  it("after approval, deploy executes the prepared change sets and creates none", () => {
    const stage = stagesOf("pipeline-orders-infra").find((s) => s.Name === "prod") as Stage;
    const commands = commandsOf(buildSpecOf(t, stage));
    // The name comes from Prepare (CHANGE_SET); Deploy doesn't make one.
    expect(commands.join("\n")).not.toContain("change-sets.ts name");
    expect(commands).toContain(
      'if [ -z "$CHANGE_SET" ] || [ -z "$CHANGE_SET_IDS" ]; then echo "CHANGE_SET and CHANGE_SET_IDS must come from this stage\'s Prepare action."; false; fi',
    );
    expect(commands.at(-1)).toBe(
      'node change-sets.ts execute cdk.out "$TARGET_ACCOUNT" "$TARGET_REGION" "$CHANGE_SET" aws-cdk/bin/cdk',
    );
    // No plain `cdk deploy` here: that would compute new changes after the approval.
    expect(commands.join("\n")).not.toMatch(/cdk deploy/);
  });

  it("deploys an environment without approval exactly as before: one cdk deploy, no change sets", () => {
    const dev = threeEnvironments[0] as (typeof threeEnvironments)[0];
    const stage = stagesOf("pipeline-orders-infra").find((s) => s.Name === "dev") as Stage;
    expect(stage.Actions.map((a) => a.Name)).toEqual(["Deploy"]);
    expect(stage.Actions[0]?.Configuration).not.toHaveProperty("EnvironmentVariables");
    const spec = buildSpecOf(t, stage);
    expect(spec).toEqual(
      JSON.parse(
        JSON.stringify(
          deploySpec(dev, {
            step: "deploy",
            compute: "microvm-512mb",
            packageJson: "domains/orders/infra/package.json",
            chosenByUnit: false,
          }),
        ),
      ),
    );
    expect(commandsOf(spec).at(-1)).toBe(
      "node aws-cdk/bin/cdk deploy --app cdk.out --exclusively --require-approval never --ci --no-notices --progress events $STACKS",
    );
  });

  it("give the build no AWS access beyond its artifacts, logs and reports", () => {
    const build = stagesOf("pipeline-orders-infra").find((s) => s.Name === "Build") as Stage;
    for (const statement of roleStatements(t, roleIdOf(t, projectIdOf(build)))) {
      for (const action of actionsOf(statement)) expect(action).toMatch(/^(s3:|logs:|codebuild:)/);
    }
  });

  it("deploy each environment's stacks by its account and region", () => {
    for (const env of threeEnvironments) {
      const stage = stagesOf("pipeline-orders-infra").find((s) => s.Name === env.name) as Stage;
      const spec = buildSpecOf(t, stage);
      expect(spec.env.variables).toEqual(
        expect.objectContaining({
          TARGET_NAME: env.name,
          TARGET_ACCOUNT: env.account,
          TARGET_REGION: env.region,
        }),
      );
    }
  });
});

describe("the pipelines app's own pipeline", () => {
  const t = template("pipeline-platform-pipelines");

  it("deploys only to devops, without approval", () => {
    expect(stagesOf("pipeline-platform-pipelines").map((s) => s.Name)).toEqual([
      "Source",
      "Build",
      "devops",
    ]);
  });

  it("may assume only the devops account's CDK bootstrap roles", () => {
    const stage = stagesOf("pipeline-platform-pipelines").find((s) => s.Name === "devops") as Stage;
    const sts = roleStatements(t, roleIdOf(t, projectIdOf(stage))).filter((s) =>
      actionsOf(s).some((a) => a.startsWith("sts:")),
    );
    expect(sts.map((s) => s.Resource)).toEqual([bootstrapRoleArns(devops.account, devops.region)]);
  });
});

describe("compute", () => {
  /** The CodeBuild projects of a stack by role: `Build`, `Deploy-<env>`, `Prepare-<env>`. */
  function projectsOf(t: Template, stackName: string): Map<string, Record<string, unknown>> {
    const found = new Map<string, Record<string, unknown>>();
    for (const stage of stagesIn(t)) {
      for (const action of stage.Actions) {
        if (action.ActionTypeId.Provider !== "CodeBuild") continue;
        const id = ((action.Configuration ?? {}).ProjectName as { Ref: string }).Ref;
        const key = stage.Name === "Build" ? "Build" : `${action.Name}-${stage.Name}`;
        found.set(key, propsOf(t.Resources[id]));
      }
    }
    if (found.size === 0) throw new Error(`no CodeBuild projects in ${stackName}`);
    return found;
  }

  function stagesIn(t: Template): Stage[] {
    return only(t, "AWS::CodePipeline::Pipeline").Properties?.Stages as Stage[];
  }

  const ARM_SMALL = {
    Type: "ARM_CONTAINER",
    ComputeType: "BUILD_GENERAL1_SMALL",
    Image: "aws/codebuild/amazonlinux-aarch64-standard:4.0",
    ImagePullCredentialsType: "CODEBUILD",
    PrivilegedMode: false,
  };

  function microVm(computeType: string) {
    return {
      Type: "ARM_LAMBDA_MICROVM",
      ComputeType: computeType,
      Image: "aws/codebuild/amazonlinux-aarch64-lambda-microvm-standard:nodejs26",
      ImagePullCredentialsType: "CODEBUILD",
      PrivilegedMode: false,
    };
  }

  /** The synthesis with invoice-worker-infra choosing the smallest MicroVM for its deploys itself (the same compute as the default). */
  const trial = synth({
    units: units.map((u) =>
      u.name === "invoice-worker-infra" ? { ...u, compute: { deploy: "microvm-512mb" } } : u,
    ),
  });

  it("builds on EC2 ARM small and deploys on the smallest MicroVM unless something says otherwise", () => {
    for (const [name, t] of templates) {
      for (const [key, project] of projectsOf(t, name)) {
        expect(project.Environment, `${name} ${key}`).toEqual(
          key === "Build" ? ARM_SMALL : microVm("BUILD_MICROVM_BASE_512MB"),
        );
      }
    }
  });

  it("switches a unit's deploys back to EC2 ARM small when it asks, leaving the others on the default", () => {
    const { templates: found } = synth({
      units: units.map((u) =>
        u.name === "orders-infra" ? { ...u, compute: { deploy: "arm-small" } } : u,
      ),
    });
    for (const [key, project] of projectsOf(
      found.get("pipeline-orders-infra") as Template,
      "orders-infra",
    )) {
      expect(project.Environment, key).toEqual(ARM_SMALL);
    }
    for (const name of ["pipeline-invoice-worker-infra", "pipeline-platform-pipelines"]) {
      expect(found.get(name), name).toEqual(templates.get(name));
    }
  });

  it("changes nothing in the pipelines of units without an override", () => {
    for (const name of ["pipeline-orders-infra", "pipeline-platform-pipelines"]) {
      expect(trial.templates.get(name)).toEqual(templates.get(name));
    }
  });

  it("runs a unit's deploy actions on MicroVM when it asks, and its Build on EC2", () => {
    const t = trial.templates.get("pipeline-invoice-worker-infra") as Template;
    const projects = projectsOf(t, "pipeline-invoice-worker-infra");
    // Every target's Deploy, and the Prepare of each that needs approval.
    expect([...projects.keys()].sort()).toEqual([
      "Build",
      "Deploy-dev",
      "Deploy-prod",
      "Deploy-staging",
      "Prepare-prod",
      "Prepare-staging",
    ]);
    for (const [key, project] of projects) {
      expect(project.Environment, key).toEqual(
        key === "Build" ? ARM_SMALL : microVm("BUILD_MICROVM_BASE_512MB"),
      );
    }
  });

  it("uses nothing MicroVM refuses: no cache, VPC, file systems, batch, custom image or long timeout", () => {
    const t = trial.templates.get("pipeline-invoice-worker-infra") as Template;
    for (const [key, project] of projectsOf(t, "pipeline-invoice-worker-infra")) {
      if (key === "Build") continue;
      expect(project.Cache, key).toEqual({ Type: "NO_CACHE" });
      for (const refused of ["VpcConfig", "FileSystemLocations", "BuildBatchConfig"]) {
        expect(project, key).not.toHaveProperty(refused);
      }
      expect(project.TimeoutInMinutes, key).toBe(60);
      expect((project.Environment as { Image: string }).Image).toBe(MICROVM_IMAGE);
      expect(project.Environment).not.toHaveProperty("ComputeConfiguration");
      expect(project.Environment).not.toHaveProperty("Fleet");
    }
    // The pipeline starts single builds, never batches.
    for (const stage of stagesIn(t)) {
      for (const action of stage.Actions) {
        expect(action.Configuration ?? {}).not.toHaveProperty("BatchEnabled");
      }
    }
  });

  it("keeps a MicroVM unit's roles, buildspecs and everything else as they were, but the compute it prints", () => {
    const before = templates.get("pipeline-invoice-worker-infra") as Template;
    const after = trial.templates.get("pipeline-invoice-worker-infra") as Template;
    const withoutCompute = (t: Template) =>
      Object.fromEntries(
        Object.entries(t.Resources).map(([id, r]) => {
          if (r.Type !== "AWS::CodeBuild::Project") return [id, r];
          const { Environment: _, Source: source, ...rest } = r.Properties ?? {};
          const spec = JSON.parse((source as { BuildSpec: string }).BuildSpec) as BuildSpecJson;
          const variables = Object.fromEntries(
            Object.entries(spec.env.variables).filter(([k]) => !k.startsWith("LAUNCHWAY_")),
          );
          return [
            id,
            { ...r, Properties: { ...rest, spec: { ...spec, env: { ...spec.env, variables } } } },
          ];
        }),
      );
    expect(withoutCompute(after)).toEqual(withoutCompute(before));
  });

  it("runs a unit's Build on MicroVM when it asks, leaving its deploys on the default", () => {
    const { templates: found } = synth({
      units: units.map((u) =>
        u.name === "orders-infra" ? { ...u, compute: { build: "microvm-2gb" } } : u,
      ),
    });
    const t = found.get("pipeline-orders-infra") as Template;
    for (const [key, project] of projectsOf(t, "pipeline-orders-infra")) {
      expect(project.Environment, key).toEqual(
        microVm(key === "Build" ? "BUILD_MICROVM_BASE_2GB" : "BUILD_MICROVM_BASE_512MB"),
      );
    }
  });

  it("follows the repository's default, and a unit's own choice wins over it", () => {
    const { templates: found } = synth({
      pipelines: { compute: { build: "microvm-4gb", deploy: "microvm-1gb" } },
      units: units.map((u) =>
        u.name === "orders-infra" ? { ...u, compute: { deploy: "arm-small" } } : u,
      ),
    });
    for (const [key, project] of projectsOf(
      found.get("pipeline-invoice-worker-infra") as Template,
      "invoice-worker-infra",
    )) {
      expect(project.Environment, key).toEqual(
        microVm(key === "Build" ? "BUILD_MICROVM_BASE_4GB" : "BUILD_MICROVM_BASE_1GB"),
      );
    }
    for (const [key, project] of projectsOf(
      found.get("pipeline-orders-infra") as Template,
      "orders-infra",
    )) {
      expect(project.Environment, key).toEqual(
        key === "Build" ? microVm("BUILD_MICROVM_BASE_4GB") : ARM_SMALL,
      );
    }
    // The pipelines app's own pipeline follows the default too.
    const own = projectsOf(
      found.get("pipeline-platform-pipelines") as Template,
      "platform-pipelines",
    );
    expect(own.get("Deploy-devops")?.Environment).toEqual(microVm("BUILD_MICROVM_BASE_1GB"));
  });

  it("maps every MicroVM size to its documented compute type", () => {
    const sizes = {
      "microvm-512mb": "BUILD_MICROVM_BASE_512MB",
      "microvm-1gb": "BUILD_MICROVM_BASE_1GB",
      "microvm-2gb": "BUILD_MICROVM_BASE_2GB",
      "microvm-4gb": "BUILD_MICROVM_BASE_4GB",
      "microvm-8gb": "BUILD_MICROVM_BASE_8GB",
    } as const;
    for (const [compute, computeType] of Object.entries(sizes) as [PipelineCompute, string][]) {
      const { templates: found } = synth({
        units: [{ name: "shop", root: "sites/shop", kind: "site", compute: { deploy: compute } }],
      });
      const projects = projectsOf(found.get("pipeline-shop") as Template, "shop");
      expect(projects.get("Deploy-dev")?.Environment).toEqual(microVm(computeType));
    }
  });

  it("refuses an unknown default compute", () => {
    expect(() =>
      synth({ pipelines: { compute: { build: "arm-small", deploy: "lambda" as "arm-small" } } }),
    ).toThrow(/pipelines\.compute\.deploy is "lambda", which is not a pipeline compute/);
  });
});

describe("what each step prints about its compute", () => {
  /** The buildspec of every CodeBuild project of a stack, by `Build`, `Deploy-<env>` or `Prepare-<env>`. */
  function specsOf(t: Template): Map<string, BuildSpecJson> {
    const found = new Map<string, BuildSpecJson>();
    for (const stage of propsOf(only(t, "AWS::CodePipeline::Pipeline")).Stages as Stage[]) {
      for (const action of stage.Actions) {
        if (action.ActionTypeId.Provider !== "CodeBuild") continue;
        const key = stage.Name === "Build" ? "Build" : `${action.Name}-${stage.Name}`;
        found.set(key, buildSpecOf(t, stage, action.Name));
      }
    }
    return found;
  }

  const trial = synth({
    units: units.map((u) =>
      u.name === "invoice-worker-infra" ? { ...u, compute: { deploy: "microvm-512mb" } } : u,
    ),
  }).templates;
  const defaultUnit = specsOf(template("pipeline-orders-infra"));
  const overriding = specsOf(trial.get("pipeline-invoice-worker-infra") as Template);
  const STEP_KEYS = [
    "Build",
    "Deploy-dev",
    "Prepare-staging",
    "Deploy-staging",
    "Prepare-prod",
    "Deploy-prod",
  ];

  it("starts every step with its compute, where it was chosen, its image and the image's tools", () => {
    for (const specs of [defaultUnit, overriding]) {
      expect([...specs.keys()].sort()).toEqual([...STEP_KEYS].sort());
      for (const [key, spec] of specs) {
        const install = spec.phases.install?.commands ?? [];
        expect(install.slice(0, 3), key).toEqual([
          'echo "Compute: $LAUNCHWAY_COMPUTE ($LAUNCHWAY_COMPUTE_TYPE), from $LAUNCHWAY_COMPUTE_FROM"',
          'echo "Image: $CODEBUILD_BUILD_IMAGE"',
          'for tool in bash curl tar sha256sum aws; do if command -v "$tool" >/dev/null; then echo "$tool: $("$tool" --version 2>&1 | sed -n 1p)"; else echo "$tool: not on this image"; fi; done',
        ]);
      }
    }
  });

  it("names the repository default for a unit that chose nothing", () => {
    for (const [key, spec] of defaultUnit) {
      const step = key === "Build" ? "build" : "deploy";
      expect(spec.env.variables, key).toEqual(
        expect.objectContaining({
          LAUNCHWAY_COMPUTE: step === "build" ? "arm-small" : "microvm-512mb",
          LAUNCHWAY_COMPUTE_TYPE:
            step === "build" ? "BUILD_GENERAL1_SMALL" : "BUILD_MICROVM_BASE_512MB",
          LAUNCHWAY_COMPUTE_FROM: `the repository default (platform/config pipelines.compute.${step})`,
          LAUNCHWAY_COMPUTE_SETTING: `launchway.compute.${step} in domains/orders/infra/package.json`,
        }),
      );
    }
  });

  it("names the unit's package.json for the step it chose, and the default for the other", () => {
    const file = "domains/orders/projects/invoice-worker/infra/package.json";
    for (const [key, spec] of overriding) {
      expect(spec.env.variables, key).toEqual(
        expect.objectContaining(
          key === "Build"
            ? {
                LAUNCHWAY_COMPUTE: "arm-small",
                LAUNCHWAY_COMPUTE_TYPE: "BUILD_GENERAL1_SMALL",
                LAUNCHWAY_COMPUTE_FROM:
                  "the repository default (platform/config pipelines.compute.build)",
                LAUNCHWAY_COMPUTE_SETTING: `launchway.compute.build in ${file}`,
              }
            : {
                LAUNCHWAY_COMPUTE: "microvm-512mb",
                LAUNCHWAY_COMPUTE_TYPE: "BUILD_MICROVM_BASE_512MB",
                LAUNCHWAY_COMPUTE_FROM: `launchway.compute.deploy in ${file}`,
                LAUNCHWAY_COMPUTE_SETTING: `launchway.compute.deploy in ${file}`,
              },
        ),
      );
    }
    // What the log shows, with the variables in place.
    const deploy = overriding.get("Deploy-dev")?.env.variables ?? {};
    expect(
      `Compute: ${deploy.LAUNCHWAY_COMPUTE} (${deploy.LAUNCHWAY_COMPUTE_TYPE}), from ${deploy.LAUNCHWAY_COMPUTE_FROM}`,
    ).toBe(
      `Compute: microvm-512mb (BUILD_MICROVM_BASE_512MB), from launchway.compute.deploy in ${file}`,
    );
  });

  it("checks for the AWS CLI before anything else in Prepare and the approved Deploy, which call it", () => {
    for (const specs of [defaultUnit, overriding]) {
      for (const [key, spec] of specs) {
        const install = spec.phases.install?.commands ?? [];
        const usesAws =
          key.startsWith("Prepare-") || ["Deploy-staging", "Deploy-prod"].includes(key);
        if (usesAws) {
          expect(commandsOf(spec).join("\n"), key).toContain("change-sets.ts");
          expect(install[3], key).toBe(AWS_CLI_CHECK);
          expect(install[4], key).toBe("bash install-toolchain.sh node");
        } else {
          expect(commandsOf(spec), key).not.toContain(AWS_CLI_CHECK);
        }
      }
    }
  });

  it("gives every phase the failure hint as its finally, and keeps aborting on failure", () => {
    for (const specs of [defaultUnit, overriding]) {
      for (const [key, spec] of specs) {
        for (const [name, phase] of Object.entries(spec.phases)) {
          expect(phase, `${key} ${name}`).toEqual({
            "on-failure": "ABORT",
            commands: expect.any(Array),
            finally: [FAILURE_HINT],
          });
          // The hint is never a command: a failing hint can't be what fails a phase.
          expect(phase.commands, `${key} ${name}`).not.toContain(FAILURE_HINT);
        }
      }
    }
    expect(FAILURE_HINT).toBe(
      'if [ "$CODEBUILD_BUILD_SUCCEEDING" = 0 ]; then echo "$LAUNCHWAY_COMPUTE_HINT"; fi',
    );
  });

  it("hints at the step's package.json and the sizes to switch to", () => {
    const hint = (specs: Map<string, BuildSpecJson>, key: string) =>
      specs.get(key)?.env.variables.LAUNCHWAY_COMPUTE_HINT ?? "";
    const microVm = hint(overriding, "Deploy-prod");
    expect(microVm).toBe(
      'This step ran on microvm-512mb (BUILD_MICROVM_BASE_512MB). If the log above shows the process was killed (exit code 137, "Killed"), "JavaScript heap out of memory", "No space left on device" or "command not found", the compute may be too small or lack a tool: set launchway.compute.deploy in domains/orders/projects/invoice-worker/infra/package.json to a larger size (microvm-1gb, microvm-2gb, microvm-4gb or microvm-8gb) or arm-small, then merge. See platform/pipelines/README.md, "Compute".',
    );
    expect(hint(defaultUnit, "Build")).toContain(
      "set launchway.compute.build in domains/orders/infra/package.json to a larger size (microvm-4gb or microvm-8gb), then merge.",
    );
    expect(computeAlternatives("microvm-4gb")).toBe("a larger size (microvm-8gb) or arm-small");
    expect(computeAlternatives("microvm-8gb")).toBe(
      "arm-small (microvm-8gb is the largest MicroVM size)",
    );
  });

  it("refuses a compute that is not the unit's own choice", () => {
    const app = new App();
    expect(
      () =>
        new UnitPipelineStack(app, {
          unit: { ...(units[0] as DeployUnit), compute: { deploy: "microvm-1gb" } },
          devops,
          targets: [],
          environments: [],
          compute: { build: "arm-small", deploy: "arm-small" },
        }),
    ).toThrow(/compute\.deploy is arm-small, but the unit chose microvm-1gb/);
  });
});

describe("the compute commands, run in bash", () => {
  const variables = computeVariables({
    step: "deploy",
    compute: "microvm-512mb",
    packageJson: "domains/orders/projects/invoice-worker/infra/package.json",
    chosenByUnit: true,
  });
  const empty = mkdtempSync(path.join(tmpdir(), "no-tools-"));
  const withAws = mkdtempSync(path.join(tmpdir(), "with-aws-"));
  writeFileSync(path.join(withAws, "aws"), "#!/bin/sh\necho aws-cli/2.0.0 test\n", { mode: 0o755 });

  /** Runs one command as CodeBuild would, in bash with the buildspec's variables. */
  function run(command: string, env: Record<string, string>) {
    // stdin closed and HOME empty: no profile or rc file of this machine is read.
    const result = spawnSync("/bin/bash", ["--noprofile", "--norc", "-c", command], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...variables, CODEBUILD_BUILD_IMAGE: "test-image", HOME: empty, ...env },
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  }

  afterAll(() => {
    rmSync(empty, { recursive: true, force: true });
    rmSync(withAws, { recursive: true, force: true });
  });

  it("prints the hint only when the step is failing, and always exits 0", () => {
    expect(run(FAILURE_HINT, { CODEBUILD_BUILD_SUCCEEDING: "1" })).toEqual({
      status: 0,
      stdout: "",
      stderr: "",
    });
    const failing = run(FAILURE_HINT, { CODEBUILD_BUILD_SUCCEEDING: "0" });
    expect(failing.status).toBe(0);
    expect(failing.stdout).toBe(`${variables.LAUNCHWAY_COMPUTE_HINT}\n`);
  });

  it("fails at once without the AWS CLI, naming the compute and the line to change", () => {
    const missing = run(AWS_CLI_CHECK, { PATH: empty });
    expect(missing.status).not.toBe(0);
    expect(missing.stdout).toContain(
      "the image of microvm-512mb (test-image) has none. Set launchway.compute.deploy in domains/orders/projects/invoice-worker/infra/package.json to arm-small",
    );
    expect(run(AWS_CLI_CHECK, { PATH: withAws })).toEqual({ status: 0, stdout: "", stderr: "" });
  });

  it("prints the tool versions, or that a tool is missing, and never fails", () => {
    const lines = ["Compute", "Image", "for tool"].map(
      (start) => STEP_INFO_COMMANDS.find((c) => c.includes(start)) as string,
    );
    const missing = run(lines.join("\n"), { PATH: empty });
    expect(missing.status).toBe(0);
    expect(missing.stdout).toBe(
      [
        "Compute: microvm-512mb (BUILD_MICROVM_BASE_512MB), from launchway.compute.deploy in domains/orders/projects/invoice-worker/infra/package.json",
        "Image: test-image",
        ...IMAGE_TOOLS.map((tool) => `${tool}: not on this image`),
        "",
      ].join("\n"),
    );
    const found = run(lines[2] as string, { PATH: `${withAws}:/usr/bin:/bin` });
    expect(found.status).toBe(0);
    expect(found.stdout).toContain("aws: aws-cli/2.0.0 test\n");
  });
});
