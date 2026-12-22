import {
  type CfnResource,
  type IAspect,
  type IPolicyValidationContext,
  type IPolicyValidationPlugin,
  type IResolvable,
  type IResolveContext,
  type PolicyValidationPluginReport,
  RemovalPolicy,
  Stack,
  Token,
  Tokenization,
} from "aws-cdk-lib";
import { CfnGlobalTable, CfnTable } from "aws-cdk-lib/aws-dynamodb";
import { CfnFunction } from "aws-cdk-lib/aws-lambda";
import { CfnLogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";
import { CfnQueue } from "aws-cdk-lib/aws-sqs";
import { NagMessageLevel, NagPack, type NagPackProps, NagRuleCompliance } from "cdk-nag";
import type { IConstruct } from "constructs";
import { suppressHint } from "./suppress.ts";

/**
 * Launchway's own checks, run next to `cdk-nag`'s AWS Solutions rules. Accept a finding only
 * with `suppress(construct, "Launchway-…", reason)`.
 *
 * - `Launchway-NoCustomerManagedKey` (error): a customer-managed KMS key costs $1 a month.
 *   The patterns use AWS-managed encryption; a key needs a person's approval (AGENTS.md, rule 2).
 * - `Launchway-NoIamUser` (error): no IAM users or access keys (AGENTS.md, rule 3).
 * - `Launchway-LambdaArm64` (warning): Lambdas run on ARM (Graviton), which costs less.
 */
export class LaunchwayChecks extends NagPack {
  readonly name = "Launchway";

  constructor(scope?: IConstruct, props?: NagPackProps) {
    super(scope, props);
    this.packName = "Launchway";
  }

  protected checkResource(node: CfnResource): void {
    this.applyRule({
      ruleSuffixOverride: "NoCustomerManagedKey",
      info: "The template creates a customer-managed KMS key, which costs $1 a month.",
      explanation:
        "Launchway uses AWS-managed encryption by default. A customer-managed key needs a person's approval; once approved, suppress this finding with the reason.",
      level: NagMessageLevel.ERROR,
      rule: (r: CfnResource) =>
        r.cfnResourceType === "AWS::KMS::Key"
          ? NagRuleCompliance.NON_COMPLIANT
          : NagRuleCompliance.NOT_APPLICABLE,
      node,
    });
    this.applyRule({
      ruleSuffixOverride: "NoIamUser",
      info: "The template creates an IAM user or access key.",
      explanation:
        "People sign in through IAM Identity Center, GitHub uses OIDC and workloads use roles. Use a role instead.",
      level: NagMessageLevel.ERROR,
      rule: (r: CfnResource) =>
        r.cfnResourceType === "AWS::IAM::User" || r.cfnResourceType === "AWS::IAM::AccessKey"
          ? NagRuleCompliance.NON_COMPLIANT
          : NagRuleCompliance.NOT_APPLICABLE,
      node,
    });
    this.applyRule({
      ruleSuffixOverride: "LambdaArm64",
      info: "The Lambda function does not run on ARM (arm64).",
      explanation:
        "ARM Lambdas cost about 20% less for the same work. Use the patterns' functions.",
      level: NagMessageLevel.WARN,
      rule: (r: CfnResource) => {
        if (!(r instanceof CfnFunction)) return NagRuleCompliance.NOT_APPLICABLE;
        const architectures = Stack.of(r).resolve(r.architectures) as string[] | undefined;
        return architectures?.includes("arm64")
          ? NagRuleCompliance.COMPLIANT
          : NagRuleCompliance.NON_COMPLIANT;
      },
      node,
    });
  }
}

/**
 * The template `Metadata` key that marks a template as checked on synthesis, with the names of
 * the validation plugins that `addChecks()` registers. `pnpm check:templates`
 * (packages/repo-checks/src/templates) fails on a synthesized template without it.
 */
export const CHECKS_METADATA_KEY = "Launchway::Checks";
export const CHECKS_METADATA_VALUE: readonly string[] = [
  "AwsSolutions",
  "Launchway",
  "LaunchwaySuppressions",
];

/**
 * Adds `CHECKS_METADATA_KEY` to the template of every stack it visits, nested stacks included.
 * Stacks inside a nested `Stage` are synthesized before the app's aspects run, so they are not
 * marked; Launchway apps create their stacks directly in the app.
 */
export class MarkChecked implements IAspect {
  visit(node: IConstruct): void {
    if (!Stack.isStack(node)) return;
    node.templateOptions.metadata = {
      ...node.templateOptions.metadata,
      [CHECKS_METADATA_KEY]: [...CHECKS_METADATA_VALUE],
    };
  }
}

/**
 * Wraps a rule pack so that only errors fail synthesis. CDK fails synthesis when a plugin
 * reports any violation, warnings included; with this wrapper warnings are only reported.
 * Errors are reported as `fatal`, which CDK does not let `Validations.acknowledge()` hide, and
 * every finding says how to accept it with `suppress()`.
 */
export class FailOnErrors implements IPolicyValidationPlugin {
  readonly name: string;
  readonly version?: string;
  readonly ruleIds?: string[];

  private readonly inner: IPolicyValidationPlugin;

  constructor(inner: IPolicyValidationPlugin) {
    this.inner = inner;
    this.name = inner.name;
    if (inner.version !== undefined) this.version = inner.version;
    if (inner.ruleIds !== undefined) this.ruleIds = inner.ruleIds;
  }

  validate(context: IPolicyValidationContext): PolicyValidationPluginReport {
    const report = this.inner.validate(context);
    const violations = report.violations.map((v) => ({
      ...v,
      // CDK lets Validations.of(x).acknowledge() hide an "error" and prints "Acknowledge with
      // '<Pack>::<rule>'" under it. A "fatal" finding can't be acknowledged that way, so the
      // only way to accept it is suppress(), which the suggested fix names.
      ...(v.severity === "error" ? { severity: "fatal" } : {}),
      fix: suppressHint(v.ruleName),
    }));
    return {
      ...report,
      violations,
      success: violations.every((v) => v.severity !== "error" && v.severity !== "fatal"),
    };
  }
}

export interface SecureDefaultsProps {
  /** Production gets deletion protection and backups on data stores. */
  readonly production: boolean;
}

/**
 * Fills in safe, low-cost defaults that a resource left unset (design.md section 7).
 *
 * - Log groups without a retention keep logs for one month.
 * - SQS queues without encryption settings use SQS-managed encryption.
 * - In production, DynamoDB tables (`Table`) and global tables (`TableV2`, on every replica)
 *   get deletion protection and point-in-time recovery unless set explicitly.
 * - In production, DynamoDB tables, global tables and SQS queues are always retained when they
 *   are removed from the stack or replaced (`DeletionPolicy` and `UpdateReplacePolicy` Retain),
 *   so a deployment never deletes their data.
 */
export class SecureDefaults implements IAspect {
  private readonly props: SecureDefaultsProps;

  constructor(props: SecureDefaultsProps) {
    this.props = props;
  }

  visit(node: IConstruct): void {
    if (node instanceof CfnLogGroup && node.retentionInDays === undefined) {
      node.retentionInDays = RetentionDays.ONE_MONTH;
    }
    if (
      node instanceof CfnQueue &&
      node.kmsMasterKeyId === undefined &&
      node.sqsManagedSseEnabled === undefined
    ) {
      node.sqsManagedSseEnabled = true;
    }
    if (!this.props.production) return;
    if (node instanceof CfnTable) {
      node.deletionProtectionEnabled ??= true;
      node.pointInTimeRecoverySpecification ??= { pointInTimeRecoveryEnabled: true };
      node.applyRemovalPolicy(RemovalPolicy.RETAIN);
    }
    if (node instanceof CfnGlobalTable) {
      node.replicas = protectReplicas(node.replicas);
      node.applyRemovalPolicy(RemovalPolicy.RETAIN);
    }
    if (node instanceof CfnQueue) {
      node.applyRemovalPolicy(RemovalPolicy.RETAIN);
    }
  }
}

type Replicas = CfnGlobalTable["replicas"];
type Replica = CfnGlobalTable.ReplicaSpecificationProperty;

/**
 * Deletion protection and point-in-time recovery on every replica of a global table, unless the
 * replica sets them. `TableV2` renders its replicas lazily, so this wraps them in a token that
 * patches them when the template is written.
 */
function protectReplicas(replicas: Replicas): Replicas {
  const patch = (replica: Replica | IResolvable): Replica | IResolvable =>
    Tokenization.isResolvable(replica)
      ? replica
      : {
          ...replica,
          deletionProtectionEnabled: replica.deletionProtectionEnabled ?? true,
          pointInTimeRecoverySpecification: replica.pointInTimeRecoverySpecification ?? {
            pointInTimeRecoveryEnabled: true,
          },
        };
  if (Array.isArray(replicas)) return replicas.map(patch);
  return new PatchedReplicas(replicas as IResolvable, patch);
}

/** Resolves the replicas of a global table, then patches each one. */
class PatchedReplicas implements IResolvable {
  readonly creationStack: string[] = [];
  private readonly inner: IResolvable;
  private readonly patch: (replica: Replica | IResolvable) => Replica | IResolvable;

  constructor(
    inner: IResolvable,
    patch: (replica: Replica | IResolvable) => Replica | IResolvable,
  ) {
    this.inner = inner;
    this.patch = patch;
  }

  resolve(context: IResolveContext): unknown {
    const value = this.inner.resolve(context) as unknown;
    return Array.isArray(value) ? value.map(this.patch) : value;
  }

  toString(): string {
    return Token.asString(this);
  }
}
