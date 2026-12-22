/**
 * The change sets of an environment that needs approval (design.md section 6, "Approval"), for a
 * pipeline's Prepare and Deploy actions:
 *
 *   node change-sets.ts name      <pipeline execution ID> <CodeBuild build number>
 *   node change-sets.ts prepare   <cdk.out> <account> <region> <change set> <cdk CLI>
 *   node change-sets.ts summarize <cdk.out> <account> <region> <change set> <out folder>
 *   node change-sets.ts execute   <cdk.out> <account> <region> <change set> <cdk CLI>
 *
 * A change set is named `launchway-<pipeline execution ID>-<build number of the Prepare
 * project>`: unique per Prepare attempt, so a retry never meets a name already used, and Prepare
 * never deletes or replaces a change set (its role can't).
 *
 * Prepare runs `prepare`, with the target account's change-set role (`$CHANGE_SET_ROLE_ARN`,
 * platform/accounts), never the CDK deploy role:
 *
 * 1. It reads every stack of the environment (DescribeStacks) and stops, before anything is
 *    published or created, when one can't be prepared: a stack whose first creation failed
 *    (ROLLBACK_COMPLETE, ROLLBACK_FAILED), which only deleting fixes and which a person must
 *    delete, or a stack whose template has no resources, which `cdk deploy` would delete.
 * 2. It publishes the stacks' assets (code and templates) with the CDK CLI's `publish-assets`,
 *    which uses the account's file publishing role and, to read the bootstrap version, the
 *    change-set role (it rewrites the stacks' `assumeRoleArn` in this copy of manifest.json).
 * 3. It creates each stack's change set itself (CreateChangeSet), as `cdk deploy
 *    --method=prepare-change-set` would (CDK CLI 2.1151.0): the template from the assets bucket,
 *    the capabilities, the CDK CloudFormation execution role, the stack's tags and notification
 *    topics from the cloud assembly, `UsePreviousValue` for the parameters the stack already has,
 *    nested stacks included; type CREATE for a stack that doesn't exist yet or is still in
 *    REVIEW_IN_PROGRESS. A change set of the same name already there stops it: it never
 *    overwrites one. It never deletes a stack, changes termination protection (Deploy does, after
 *    the approval) or executes anything.
 *
 * Then `summarize` describes each stack's change set and writes what will change into the out
 * folder, as `summary.b64` (gzip, then base64, at most SUMMARY_BUDGET characters; with each
 * stack's change set ID), `totals.txt` (one line) and `ids.txt` (`<stack name>=<change set ID>`,
 * space separated). The buildspec exports them as CodePipeline output variables: `pnpm
 * release:approve` reads them from the devops account (ListActionExecutions), and the Deploy
 * action gets the change set name and IDs from them; the full table is printed in the build log.
 *
 * After the approval, Deploy runs `execute` with `$CHANGE_SET_IDS`, the IDs Prepare exported: it
 * checks every stack's change set first and refuses to start if one is missing, can no longer be
 * executed, or **isn't the change set whose ID was summarized** (one an earlier attempt of the
 * same run already executed counts as deployed, so a retry resumes). Then it runs
 * `cdk deploy --method=execute-change-set --change-set-name <change set ID>` for each stack with
 * changes, in dependency order: the CDK CLI describes and executes exactly that change set (by
 * its ARN), so what was approved is what is deployed. A stack whose change set had no changes
 * only gets its termination protection aligned with the cloud assembly (what the CDK CLI does
 * before executing a change set). `execute` uses the CDK deploy role, `$DEPLOY_ROLE_ARN`.
 *
 * Every call to CloudFormation goes through the AWS CLI (in the CodeBuild image), with temporary
 * credentials of the role, which the CodeBuild role may assume.
 *
 * This file is copied into the build output and run there with plain `node`: it imports only
 * Node's own modules and `stacks-for.ts`, which is copied with it.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { stacksForEnvironment } from "./stacks-for.ts";

/**
 * The version of the summary format. `packages/release/src/change-summary.ts` reads it. 2: names
 * with the build number, and each stack's change set ID.
 */
export const SUMMARY_VERSION = 2;

/**
 * The most characters `summary.b64` may have. CodePipeline allows 122,880 bytes for all output
 * variables of one action together; the other two are short.
 */
export const SUMMARY_BUDGET = 100_000;

const EXECUTION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** What CloudFormation accepts as a change set name: a letter, then letters, digits, hyphens. */
export const CLOUDFORMATION_CHANGE_SET_NAME = /^[a-zA-Z][-a-zA-Z0-9]{0,127}$/;

/**
 * The change set name of one Prepare attempt: `launchway-<pipeline execution ID>-<build
 * number>`, where the build number is the Prepare project's `CODEBUILD_BUILD_NUMBER`, which
 * grows with every build of the project. At most 57 characters.
 */
export function changeSetName(executionId: string, buildNumber: string): string {
  if (!EXECUTION_ID.test(executionId)) {
    throw new Error(
      `"${executionId}" is not a pipeline execution ID; PIPELINE_EXECUTION_ID must be #{codepipeline.PipelineExecutionId}.`,
    );
  }
  if (!/^[1-9][0-9]{0,9}$/.test(buildNumber)) {
    throw new Error(
      `"${buildNumber}" is not a CodeBuild build number; it must be $CODEBUILD_BUILD_NUMBER.`,
    );
  }
  const name = `launchway-${executionId}-${buildNumber}`;
  if (!CLOUDFORMATION_CHANGE_SET_NAME.test(name)) {
    throw new Error(`${name} is not a valid CloudFormation change set name.`);
  }
  return name;
}

/** Whether a change set name was made by `changeSetName` for this pipeline execution. */
export function belongsToExecution(changeSet: string, executionId: string): boolean {
  return (
    EXECUTION_ID.test(executionId) &&
    new RegExp(`^launchway-${executionId}-[1-9][0-9]{0,9}$`).test(changeSet)
  );
}

// --- What DescribeChangeSet returns (only the fields used) -------------------------------------

export interface ResourceChangeDescription {
  readonly Action?: string;
  readonly LogicalResourceId?: string;
  readonly PhysicalResourceId?: string;
  readonly ResourceType?: string;
  readonly Replacement?: string;
  readonly PolicyAction?: string;
}

export interface ChangeSetDescription {
  /** The change set's ARN: unique, never reused, even for a change set of the same name. */
  readonly ChangeSetId?: string;
  readonly ChangeSetName?: string;
  readonly Status?: string;
  readonly StatusReason?: string;
  readonly ExecutionStatus?: string;
  readonly CreationTime?: string;
  readonly Changes?: readonly {
    readonly Type?: string;
    readonly ResourceChange?: ResourceChangeDescription;
  }[];
  readonly NextToken?: string;
}

/** What CloudFormation knows about a stack's change set: its description, or that there is none. */
export type Described = ChangeSetDescription | "not-found";

/** The calls to CloudFormation, through the AWS CLI in the pipeline and fakes in the tests. */
export interface CloudFormation {
  /** All pages of DescribeChangeSet merged, or "not-found". */
  describeChangeSet(stackName: string, changeSetName: string): Described;
}

/** What DescribeStacks returns for one stack (only the fields used). */
export interface StackDescription {
  readonly StackStatus?: string;
  readonly EnableTerminationProtection?: boolean;
  readonly Parameters?: readonly { readonly ParameterKey?: string }[];
}

/** The CreateChangeSet request, as `aws cloudformation create-change-set --cli-input-json` takes it. */
export interface CreateChangeSetInput {
  readonly StackName: string;
  readonly ChangeSetName: string;
  readonly ChangeSetType: "CREATE" | "UPDATE";
  readonly TemplateURL: string;
  readonly Parameters: readonly (
    | { readonly ParameterKey: string; readonly UsePreviousValue: true }
    | { readonly ParameterKey: string; readonly ParameterValue: string }
  )[];
  readonly Capabilities: readonly string[];
  readonly RoleARN: string;
  readonly Tags: readonly { readonly Key: string; readonly Value: string }[];
  readonly NotificationARNs?: readonly string[];
  readonly IncludeNestedStacks: true;
  readonly Description: string;
}

/** DescribeStacks for one stack. */
export interface StackReader {
  /** DescribeStacks for one stack, or "not-found". */
  describeStack(stackName: string): StackDescription | "not-found";
}

/** The calls Prepare makes: reading stacks, creating change sets. It never deletes one. */
export interface ChangeSetWriter extends CloudFormation, StackReader {
  /** CreateChangeSet; returns the new change set's ID (its ARN). */
  createChangeSet(input: CreateChangeSetInput): string;
}

/** The calls Deploy makes besides executing (which the CDK CLI does). */
export interface DeployCloudFormation extends CloudFormation, StackReader {
  updateTerminationProtection(stackName: string, enable: boolean): void;
}

// --- The summary --------------------------------------------------------------------------------

export interface ResourceChange {
  /** Add, Modify, Remove, Import, Dynamic or SyncWithActual. */
  readonly action: string;
  readonly logicalId: string;
  readonly type: string;
  /** For Modify: True, False or Conditional. */
  readonly replacement?: string;
  /** Delete, Retain, Snapshot, ReplaceAndDelete… */
  readonly policyAction?: string;
  readonly physicalId?: string;
}

export interface StackSummary {
  /** The stack's ID in the cloud assembly, as `cdk deploy` takes it. */
  readonly stack: string;
  /** Its CloudFormation name. */
  readonly stackName: string;
  /** The ID (ARN) of the change set summarized: Deploy executes only this one. */
  readonly changeSetId: string;
  readonly status: "changes" | "no-changes";
  /** Changes by action, all of them, even when `changes` leaves some out. */
  readonly counts: Readonly<Record<string, number>>;
  /** How many changes would be replacements (True or Conditional) and removals. */
  readonly replacements: number;
  readonly removals: number;
  /** The changes; risky ones are always kept, others may be left out to fit (see `omitted`). */
  readonly changes: readonly ResourceChange[];
  /** How many changes `changes` leaves out to fit the output variable. */
  readonly omitted: number;
}

export interface ChangeSummary {
  readonly version: typeof SUMMARY_VERSION;
  readonly unit: string;
  readonly commit: string;
  readonly environment: string;
  readonly account: string;
  readonly region: string;
  readonly changeSet: string;
  readonly preparedAt: string;
  readonly stacks: readonly StackSummary[];
}

/** CloudFormation's answer for a change set without changes (the same test as the CDK CLI's). */
export function hasNoChanges(description: ChangeSetDescription): boolean {
  return (
    description.Status === "FAILED" &&
    ["The submitted information didn't contain changes.", "No updates are to be performed."].some(
      (prefix) => (description.StatusReason ?? "").startsWith(prefix),
    )
  );
}

/** The resource type of a nested stack, whose own changes the parent's change set doesn't list. */
export const NESTED_STACK_TYPE = "AWS::CloudFormation::Stack";

/** Whether a change modifies a nested stack: what changes inside it is not in the summary. */
export function isNestedStackChange(change: ResourceChange): boolean {
  return change.type === NESTED_STACK_TYPE && change.action === "Modify";
}

/**
 * Whether a change replaces or removes a resource (or may: Conditional, Dynamic), or changes a
 * nested stack, whose own changes aren't shown.
 */
export function isRisky(change: ResourceChange): boolean {
  return (
    change.action === "Remove" ||
    change.action === "Dynamic" ||
    change.replacement === "True" ||
    change.replacement === "Conditional" ||
    isNestedStackChange(change)
  );
}

function resourceChanges(description: ChangeSetDescription): ResourceChange[] {
  return (description.Changes ?? [])
    .map((c) => c.ResourceChange)
    .filter((c): c is ResourceChangeDescription => c !== undefined)
    .map((c) => ({
      action: c.Action ?? "Unknown",
      logicalId: c.LogicalResourceId ?? "?",
      type: c.ResourceType ?? "?",
      ...(c.Action === "Modify" && c.Replacement !== undefined
        ? { replacement: c.Replacement }
        : {}),
      ...(c.PolicyAction !== undefined ? { policyAction: c.PolicyAction } : {}),
      ...(c.PhysicalResourceId !== undefined ? { physicalId: c.PhysicalResourceId } : {}),
    }));
}

/**
 * One stack's part of the summary, from its change set. Throws when the change set is missing or
 * can't be executed (a prepared change set is either executable or has no changes).
 */
export function summarizeStack(
  stack: string,
  stackName: string,
  changeSet: string,
  described: Described,
): StackSummary {
  if (described === "not-found") {
    throw new Error(
      `stack ${stackName} has no change set ${changeSet}: prepare did not create it.`,
    );
  }
  const changeSetId = described.ChangeSetId;
  if (changeSetId === undefined || changeSetId === "") {
    throw new Error(`the change set ${changeSet} of stack ${stackName} has no ID.`);
  }
  if (hasNoChanges(described)) {
    return {
      stack,
      stackName,
      changeSetId,
      status: "no-changes",
      counts: {},
      replacements: 0,
      removals: 0,
      changes: [],
      omitted: 0,
    };
  }
  if (described.Status !== "CREATE_COMPLETE" || described.ExecutionStatus !== "AVAILABLE") {
    throw new Error(
      `the change set ${changeSet} of stack ${stackName} is ${described.Status}/${described.ExecutionStatus}${described.StatusReason ? ` (${described.StatusReason})` : ""}, not ready to execute.`,
    );
  }
  const changes = resourceChanges(described);
  const counts: Record<string, number> = {};
  for (const change of changes) counts[change.action] = (counts[change.action] ?? 0) + 1;
  return {
    stack,
    stackName,
    changeSetId,
    status: "changes",
    counts,
    replacements: changes.filter((c) => c.replacement === "True" || c.replacement === "Conditional")
      .length,
    removals: changes.filter((c) => c.action === "Remove").length,
    changes,
    omitted: 0,
  };
}

/** `2 to add, 1 to modify (1 replacement), 1 to remove`, or `no changes`. */
export function totals(stacks: readonly StackSummary[]): string {
  const sum = (action: string) => stacks.reduce((n, s) => n + (s.counts[action] ?? 0), 0);
  const replacements = stacks.reduce((n, s) => n + s.replacements, 0);
  const parts: string[] = [];
  const add = sum("Add");
  const modify = sum("Modify");
  const remove = sum("Remove");
  if (add > 0) parts.push(`${add} to add`);
  if (modify > 0) {
    parts.push(
      `${modify} to modify${replacements > 0 ? ` (${replacements} replacement${replacements === 1 ? "" : "s"})` : ""}`,
    );
  }
  if (remove > 0) parts.push(`${remove} to remove`);
  for (const other of ["Import", "Dynamic", "SyncWithActual"]) {
    const n = sum(other);
    if (n > 0) parts.push(`${n} ${other}`);
  }
  return parts.length === 0 ? "no changes" : parts.join(", ");
}

function encode(summary: ChangeSummary): string {
  return gzipSync(Buffer.from(JSON.stringify(summary), "utf8"), { level: 9 }).toString("base64");
}

/**
 * The summary as gzip and base64, within `budget` characters. When the whole list doesn't fit,
 * it keeps the risky changes (replacements, removals) and counts the rest in `omitted`; when even
 * those don't fit, only the counts. The build log always has the full list.
 */
export function encodeSummary(summary: ChangeSummary, budget = SUMMARY_BUDGET): string {
  const full = encode(summary);
  if (full.length <= budget) return full;
  const riskyOnly = encode({
    ...summary,
    stacks: summary.stacks.map((s) => {
      const kept = s.changes.filter(isRisky);
      return { ...s, changes: kept, omitted: s.changes.length - kept.length };
    }),
  });
  if (riskyOnly.length <= budget) return riskyOnly;
  const countsOnly = encode({
    ...summary,
    stacks: summary.stacks.map((s) => ({ ...s, changes: [], omitted: s.changes.length })),
  });
  if (countsOnly.length <= budget) return countsOnly;
  throw new Error(
    `the change summary doesn't fit in ${budget} characters even without its changes (${countsOnly.length}).`,
  );
}

/** The table printed in the build log: every change of every stack. */
export function renderSummary(summary: ChangeSummary): string {
  const lines = [
    `Change set ${summary.changeSet} for ${summary.unit} at ${summary.commit} in ${summary.environment} (${summary.account}, ${summary.region}): ${totals(summary.stacks)}`,
  ];
  for (const stack of summary.stacks) {
    lines.push(
      `  ${stack.stackName}: ${stack.status === "no-changes" ? "no changes" : totals([stack])}`,
    );
    for (const change of stack.changes) {
      const notes = [
        change.replacement === "True" ? "REPLACEMENT" : undefined,
        change.replacement === "Conditional" ? "MAY BE REPLACED" : undefined,
        change.policyAction !== undefined ? `policy ${change.policyAction}` : undefined,
        isNestedStackChange(change)
          ? "NESTED STACK: its own changes are not listed here (see its nested change set)"
          : undefined,
      ].filter(Boolean);
      lines.push(
        `    ${isRisky(change) ? "!" : " "} ${change.action.padEnd(8)} ${change.logicalId} (${change.type})${notes.length > 0 ? ` ${notes.join(", ")}` : ""}`,
      );
    }
  }
  return lines.join("\n");
}

// --- Stacks of an environment, in dependency order ----------------------------------------------

interface ManifestArtifact {
  readonly type?: string;
  readonly environment?: string;
  readonly dependencies?: readonly string[];
  readonly properties?: { readonly stackName?: string };
}

/**
 * The environment's stacks (as `stacks-for.ts` selects them), each before the stacks that depend
 * on it, with their CloudFormation names.
 */
export function orderedStacks(
  manifestJson: string,
  account: string,
  region: string,
): { id: string; stackName: string }[] {
  const selected = stacksForEnvironment(manifestJson, account, region);
  const artifacts =
    (JSON.parse(manifestJson) as { artifacts?: Record<string, ManifestArtifact> }).artifacts ?? {};
  const wanted = new Set(selected);
  const ordered: string[] = [];
  const visiting = new Set<string>();
  const visit = (id: string): void => {
    if (ordered.includes(id)) return;
    if (visiting.has(id)) throw new Error(`the stacks depend on each other in a cycle at ${id}.`);
    visiting.add(id);
    for (const dependency of artifacts[id]?.dependencies ?? []) {
      if (wanted.has(dependency)) visit(dependency);
    }
    visiting.delete(id);
    ordered.push(id);
  };
  for (const id of selected) visit(id);
  return ordered.map((id) => ({ id, stackName: artifacts[id]?.properties?.stackName ?? id }));
}

// --- Prepare ------------------------------------------------------------------------------------

/** The capabilities the CDK CLI acknowledges on every change set. */
export const CAPABILITIES = ["CAPABILITY_IAM", "CAPABILITY_NAMED_IAM", "CAPABILITY_AUTO_EXPAND"];

/** Stack states that only deleting the stack gets out of: its first creation failed. */
export const CREATION_FAILED = ["ROLLBACK_COMPLETE", "ROLLBACK_FAILED"];

/** A stack of the environment as the cloud assembly describes it, with its template. */
export interface AssemblyStack {
  /** The stack's ID in the cloud assembly. */
  readonly id: string;
  readonly stackName: string;
  /** The template's `s3://<bucket>/<key>` in the assets bucket, placeholders filled in. */
  readonly templateS3Url: string;
  readonly cfnExecRoleArn: string;
  readonly tags: Readonly<Record<string, string>>;
  readonly notificationArns?: readonly string[];
  /** The template's parameters, with their defaults. */
  readonly parameters: Readonly<Record<string, { readonly Default?: unknown }>>;
  readonly resourceCount: number;
}

interface StackProperties {
  readonly stackName?: string;
  readonly templateFile?: string;
  readonly stackTemplateAssetObjectUrl?: string;
  readonly cloudFormationExecutionRoleArn?: string;
  readonly assumeRoleArn?: string;
  readonly tags?: Record<string, string>;
  readonly notificationArns?: string[];
}

/** Fills in `${AWS::AccountId}` and `${AWS::Region}`, and `${AWS::Partition}` (aws) for role ARNs. */
function fillPlaceholders(text: string, account: string, region: string, partition = true): string {
  const filled = text.replaceAll("${AWS::AccountId}", account).replaceAll("${AWS::Region}", region);
  return partition ? filled.replaceAll("${AWS::Partition}", "aws") : filled;
}

/**
 * The environment's stacks, in dependency order, with what CreateChangeSet needs from the cloud
 * assembly: the template's URL in the assets bucket, the CloudFormation execution role, tags,
 * notification topics, and the template's parameters and resource count. `readTemplate` reads a
 * template file of the assembly.
 */
export function assemblyStacks(
  manifestJson: string,
  account: string,
  region: string,
  readTemplate: (file: string) => string,
): AssemblyStack[] {
  const artifacts =
    (JSON.parse(manifestJson) as { artifacts?: Record<string, { properties?: StackProperties }> })
      .artifacts ?? {};
  return orderedStacks(manifestJson, account, region).map(({ id, stackName }) => {
    const p = artifacts[id]?.properties ?? {};
    if (p.stackTemplateAssetObjectUrl === undefined || p.templateFile === undefined) {
      throw new Error(
        `stack ${id} has no template asset in the cloud assembly; the pipelines need CDK's default stack synthesizer (launchwayApp()).`,
      );
    }
    if (p.stackTemplateAssetObjectUrl.includes("${AWS::Partition}")) {
      throw new Error(`stack ${id}: its template URL may not use \${AWS::Partition}.`);
    }
    if (p.cloudFormationExecutionRoleArn === undefined) {
      throw new Error(
        `stack ${id} has no CloudFormation execution role in the cloud assembly; the pipelines need CDK's default stack synthesizer (launchwayApp()).`,
      );
    }
    const template = JSON.parse(readTemplate(p.templateFile)) as {
      Parameters?: Record<string, { Default?: unknown }>;
      Resources?: Record<string, unknown>;
    };
    return {
      id,
      stackName,
      templateS3Url: fillPlaceholders(p.stackTemplateAssetObjectUrl, account, region, false),
      cfnExecRoleArn: fillPlaceholders(p.cloudFormationExecutionRoleArn, account, region),
      tags: p.tags ?? {},
      ...(p.notificationArns !== undefined ? { notificationArns: p.notificationArns } : {}),
      parameters: template.Parameters ?? {},
      resourceCount: Object.keys(template.Resources ?? {}).length,
    };
  });
}

/**
 * The HTTPS address CloudFormation takes for an `s3://<bucket>/<key>` template, as the CDK CLI
 * builds it: S3's regional endpoint, path style (`restUrlFromManifest`).
 */
export function templateUrl(s3Url: string, region: string): string {
  const match = /^s3:\/\/([^/]+)\/(.+)$/.exec(s3Url);
  if (match === null) throw new Error(`"${s3Url}" is not an s3://<bucket>/<key> address.`);
  const suffix = region.startsWith("cn-") ? "amazonaws.com.cn" : "amazonaws.com";
  return `https://s3.${region}.${suffix}/${match[1]}/${match[2]}`;
}

/**
 * The manifest with every given stack's `assumeRoleArn` set to `roleArn`, so that the CDK CLI
 * (`publish-assets`) does its stack reads with the change-set role, never the deploy role. The
 * file publishing role, in the asset manifests, is left as it is.
 */
export function withAssumeRole(
  manifestJson: string,
  stackIds: readonly string[],
  roleArn: string,
): string {
  const manifest = JSON.parse(manifestJson) as {
    artifacts?: Record<string, { properties?: StackProperties & Record<string, unknown> }>;
  };
  for (const id of stackIds) {
    const artifact = manifest.artifacts?.[id];
    if (artifact?.properties?.assumeRoleArn === undefined) {
      throw new Error(`stack ${id} has no assumeRoleArn in the cloud assembly to replace.`);
    }
    artifact.properties = { ...artifact.properties, assumeRoleArn: roleArn };
  }
  return JSON.stringify(manifest, null, 2);
}

/** The stack as CloudFormation has it now, per stack name, or "not-found". */
export type ExistingStacks = ReadonlyMap<string, StackDescription | "not-found">;

/**
 * Reads every stack and refuses, naming every problem, when one can't be prepared without
 * deleting a stack first: a stack whose first creation failed (only deleting it gets it out of
 * that state), or a template without resources (the CDK CLI would delete the stack, or skip
 * it). Preparing never deletes a stack: a person does, then retries the stage.
 */
export function inspectStacks(
  cfn: ChangeSetWriter,
  stacks: readonly AssemblyStack[],
  account: string,
  region: string,
): ExistingStacks {
  const existing = new Map<string, StackDescription | "not-found">();
  const problems: string[] = [];
  for (const stack of stacks) {
    const described = cfn.describeStack(stack.stackName);
    existing.set(stack.stackName, described);
    const status = described === "not-found" ? undefined : described.StackStatus;
    if (status !== undefined && CREATION_FAILED.includes(status)) {
      problems.push(
        `${stack.stackName} is ${status}: its first creation failed, and CloudFormation can only delete it. Preparing never deletes a stack. A person must delete it (CloudFormation console, or aws cloudformation delete-stack --stack-name ${stack.stackName} --region ${region}, in account ${account}), then retry this stage with "Retry all actions".`,
      );
    }
    if (stack.resourceCount === 0) {
      problems.push(
        described === "not-found"
          ? `${stack.stackName} has no resources in its template, so there is nothing to create: remove the stack from the app, or give it resources.`
          : `${stack.stackName} has no resources in its template; deploying it would delete the stack, which preparing never does. If the stack should go, a person deletes it by hand (it is ${status}); otherwise give it resources again.`,
      );
    }
  }
  if (problems.length > 0) {
    throw new Error(`nothing was published or prepared, because:\n- ${problems.join("\n- ")}`);
  }
  return existing;
}

/** Whether CreateChangeSet must create the stack: it doesn't exist, or was never executed. */
export function isNewStack(existing: StackDescription | "not-found"): boolean {
  return existing === "not-found" || existing.StackStatus === "REVIEW_IN_PROGRESS";
}

/**
 * The CreateChangeSet request for one stack, the same one `cdk deploy
 * --method=prepare-change-set` makes (CDK CLI 2.1151.0, `FullCloudFormationDeployment`): for an
 * existing stack, every parameter it already has keeps its previous value (the CLI's default,
 * `--previous-parameters`), and the others take the template's default; a parameter without
 * either is an error.
 */
export function changeSetInput(
  stack: AssemblyStack,
  existing: StackDescription | "not-found",
  changeSet: string,
  region: string,
  description: string,
): CreateChangeSetInput {
  const create = isNewStack(existing);
  const previous = new Set(
    create || existing === "not-found"
      ? []
      : (existing.Parameters ?? []).map((p) => p.ParameterKey),
  );
  const parameters: CreateChangeSetInput["Parameters"][number][] = [];
  const missing: string[] = [];
  for (const [key, formal] of Object.entries(stack.parameters)) {
    if (previous.has(key)) parameters.push({ ParameterKey: key, UsePreviousValue: true });
    else if (formal.Default === undefined) missing.push(key);
  }
  if (missing.length > 0) {
    throw new Error(`${stack.stackName}: these parameters have no value: ${missing.join(", ")}.`);
  }
  return {
    StackName: stack.stackName,
    ChangeSetName: changeSet,
    ChangeSetType: create ? "CREATE" : "UPDATE",
    TemplateURL: templateUrl(stack.templateS3Url, region),
    Parameters: parameters,
    Capabilities: CAPABILITIES,
    RoleARN: stack.cfnExecRoleArn,
    Tags: Object.entries(stack.tags).map(([Key, Value]) => ({ Key, Value })),
    ...(stack.notificationArns !== undefined ? { NotificationARNs: stack.notificationArns } : {}),
    IncludeNestedStacks: true,
    Description: description.slice(0, 1024),
  };
}

/** Change set states that are still moving. */
const PENDING = ["CREATE_PENDING", "CREATE_IN_PROGRESS", "DELETE_PENDING", "DELETE_IN_PROGRESS"];

export interface Waiting {
  /** Waits this many milliseconds. */
  readonly sleep: (ms: number) => void;
  /** How long to wait between two looks. */
  readonly intervalMs: number;
  /** How many looks before giving up. */
  readonly attempts: number;
}

/** Five seconds between looks, at most 20 minutes. */
export const DEFAULT_WAITING: Waiting = {
  sleep: (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
  intervalMs: 5_000,
  attempts: 240,
};

/** Looks at a change set until `done` says so; throws when it takes too long. */
function waitFor(
  cfn: CloudFormation,
  stackName: string,
  changeSet: string,
  done: (described: Described) => boolean,
  what: string,
  waiting: Waiting,
): Described {
  for (let attempt = 1; ; attempt++) {
    const described = cfn.describeChangeSet(stackName, changeSet);
    if (done(described)) return described;
    if (attempt >= waiting.attempts) {
      throw new Error(
        `${stackName}: the change set ${changeSet} is still not ${what} after ${Math.round((waiting.attempts * waiting.intervalMs) / 1000)} seconds.`,
      );
    }
    waiting.sleep(waiting.intervalMs);
  }
}

/**
 * Creates each stack's change set, in order, and waits until CloudFormation has computed it.
 * Returns each stack's change set ID. It never overwrites or deletes a change set: when one of
 * this name is already there (the name is unique per Prepare attempt, so something else made
 * it), it stops. A change set without changes is kept (it FAILED with "didn't contain changes"):
 * `summarize` and `execute` read it as "no changes". Any other failure stops Prepare with
 * CloudFormation's reason.
 */
export function createChangeSets(
  cfn: ChangeSetWriter,
  stacks: readonly AssemblyStack[],
  existing: ExistingStacks,
  changeSet: string,
  region: string,
  description: string,
  waiting: Waiting = DEFAULT_WAITING,
): Map<string, string> {
  const ids = new Map<string, string>();
  for (const stack of stacks) {
    const current = existing.get(stack.stackName) ?? "not-found";
    const input = changeSetInput(stack, current, changeSet, region, description);
    if (cfn.describeChangeSet(stack.stackName, changeSet) !== "not-found") {
      throw new Error(
        `${stack.stackName} already has a change set named ${changeSet}, which this attempt didn't create. Preparing never replaces a change set; retry the stage with "Retry all actions" (a new attempt gets a new name), and find out who created it.`,
      );
    }
    console.log(
      `${stack.stackName}: creating change set ${changeSet} (${input.ChangeSetType}) with ${input.RoleARN}.`,
    );
    const id = cfn.createChangeSet(input);
    const created = waitFor(
      cfn,
      stack.stackName,
      changeSet,
      (d) => d !== "not-found" && !PENDING.includes(d.Status ?? ""),
      "created",
      waiting,
    );
    if (created === "not-found") throw new Error(`${stack.stackName}: ${changeSet} disappeared.`);
    if (created.ChangeSetId !== id) {
      throw new Error(
        `${stack.stackName}: the change set ${changeSet} is ${String(created.ChangeSetId)}, not ${id} that this attempt created.`,
      );
    }
    if (hasNoChanges(created)) {
      console.log(`${stack.stackName}: no changes (${id}).`);
    } else if (created.Status !== "CREATE_COMPLETE") {
      throw new Error(
        `${stack.stackName}: CloudFormation could not create the change set ${changeSet}: ${created.Status}${created.StatusReason ? ` (${created.StatusReason})` : ""}.`,
      );
    } else {
      console.log(`${stack.stackName}: created ${id}.`);
    }
    ids.set(stack.stackName, id);
  }
  return ids;
}

/** The CDK CLI arguments that publish the given stacks' assets, and nothing else. */
export function publishArgs(cli: string, assembly: string, stackIds: readonly string[]): string[] {
  return [
    cli,
    "publish-assets",
    "--unstable=publish-assets",
    "--app",
    assembly,
    "--exclusively",
    "--ci",
    "--no-notices",
    ...stackIds,
  ];
}

/** What `prepare` needs from outside: CloudFormation, the manifest file, and the CDK CLI. */
export interface PrepareDeps {
  readonly cfn: ChangeSetWriter;
  /** Reads a file of the cloud assembly. */
  readonly readAssemblyFile: (file: string) => string;
  /** Replaces the cloud assembly's manifest.json. */
  readonly writeManifest: (json: string) => void;
  /** Runs `node <args>`; returns the exit code. */
  readonly runNode: (args: readonly string[]) => number;
  readonly waiting?: Waiting;
}

export interface PrepareOptions {
  readonly assembly: string;
  readonly account: string;
  readonly region: string;
  readonly changeSet: string;
  readonly cli: string;
  /** The change-set role, which the CDK CLI uses for its reads instead of the deploy role. */
  readonly changeSetRoleArn: string;
  readonly description: string;
}

/**
 * Prepare, in this order: check every stack (nothing is published or created when one can't be
 * prepared), point the manifest's stacks at the change-set role, publish the assets, then create
 * the change sets. Nothing is created when publishing fails. Returns the exit code.
 */
export function prepare(options: PrepareOptions, deps: PrepareDeps): number {
  const manifestJson = deps.readAssemblyFile("manifest.json");
  const stacks = assemblyStacks(
    manifestJson,
    options.account,
    options.region,
    deps.readAssemblyFile,
  );
  const existing = inspectStacks(deps.cfn, stacks, options.account, options.region);
  const ids = stacks.map((s) => s.id);
  // The CDK CLI reads the bootstrap version with each stack's assumeRoleArn: the change-set role
  // here. It publishes with the file publishing role of the asset manifests.
  deps.writeManifest(withAssumeRole(manifestJson, ids, options.changeSetRoleArn));
  console.log(`Publishing the assets of: ${ids.join(" ")}`);
  if (deps.runNode(publishArgs(options.cli, options.assembly, ids)) !== 0) {
    console.error("Publishing the assets failed (see above); no change set was created.");
    return 1;
  }
  createChangeSets(
    deps.cfn,
    stacks,
    existing,
    options.changeSet,
    options.region,
    options.description,
    deps.waiting,
  );
  return 0;
}

// --- Summarize and execute ----------------------------------------------------------------------

export interface Target {
  readonly unit: string;
  readonly commit: string;
  readonly environment: string;
  readonly account: string;
  readonly region: string;
}

export function summarize(
  cfn: CloudFormation,
  stacks: readonly { id: string; stackName: string }[],
  target: Target,
  changeSet: string,
  now: Date,
): ChangeSummary {
  return {
    version: SUMMARY_VERSION,
    ...target,
    changeSet,
    preparedAt: now.toISOString(),
    stacks: stacks.map((s) =>
      summarizeStack(s.id, s.stackName, changeSet, cfn.describeChangeSet(s.stackName, changeSet)),
    ),
  };
}

/** Each stack's summarized change set ID, as `ids.txt` and `$CHANGE_SET_IDS` hold them. */
export function formatChangeSetIds(stacks: readonly StackSummary[]): string {
  return stacks.map((s) => `${s.stackName}=${s.changeSetId}`).join(" ");
}

/** `<stack name>=<change set ID> …` read back; throws on anything else. */
export function parseChangeSetIds(text: string): Map<string, string> {
  const ids = new Map<string, string>();
  for (const pair of text
    .trim()
    .split(/\s+/)
    .filter((p) => p !== "")) {
    const match =
      /^([A-Za-z][A-Za-z0-9-]{0,127})=(arn:aws[a-z-]*:cloudformation:[a-z0-9-]+:\d{12}:changeSet\/[A-Za-z][-A-Za-z0-9]{0,127}\/[0-9a-f-]{36})$/.exec(
        pair,
      );
    if (match === null || ids.has(match[1] as string)) {
      throw new Error(
        `CHANGE_SET_IDS is not a list of <stack name>=<change set ID>: "${pair}". It comes from the Prepare action of this stage.`,
      );
    }
    ids.set(match[1] as string, match[2] as string);
  }
  return ids;
}

export type ExecutionStep =
  | {
      readonly stack: string;
      readonly stackName: string;
      readonly run: "execute";
      /** The approved change set's ID, which the CDK CLI is given to execute. */
      readonly changeSetId: string;
    }
  | {
      readonly stack: string;
      readonly stackName: string;
      /** `no-changes`: nothing was prepared; `deployed`: an earlier attempt executed it. */
      readonly run: "skip";
      readonly reason: "no-changes" | "deployed";
      readonly why: string;
    };

const RETRY_ADVICE =
  'To deploy this commit, retry the stage with "Retry all actions" (CodePipeline console), which prepares the change sets again (from the stacks as they are now) and asks for a new approval, or start a new run.';

/** What has been deployed so far, in words that are true whatever happened before. */
export function deployedSoFar(
  steps: readonly ExecutionStep[],
  executedNow: readonly string[] = [],
): string {
  const earlier = steps
    .filter((s) => s.run === "skip" && s.reason === "deployed")
    .map((s) => s.stackName);
  const parts = [
    executedNow.length > 0
      ? `This attempt deployed: ${executedNow.join(", ")}.`
      : "This attempt deployed nothing.",
  ];
  if (earlier.length > 0) {
    parts.push(`Already deployed by an earlier attempt of this run: ${earlier.join(", ")}.`);
  }
  return parts.join(" ");
}

/**
 * What Deploy does with each stack, checked for every stack before anything runs: execute its
 * change set, or skip it because it has no changes or because an earlier attempt of this same run
 * already executed it (its change set is EXECUTE_COMPLETE), so that "Retry failed actions"
 * resumes a deploy that stopped half-way. Throws, naming every problem, when a change set is
 * missing, isn't the one summarized for the approval (its ID differs from `approvedIds`, the IDs
 * Prepare exported), or can't be executed (failed, being executed, or obsolete because the stack
 * changed since it was prepared).
 */
export function planExecution(
  cfn: CloudFormation,
  stacks: readonly { id: string; stackName: string }[],
  changeSet: string,
  approvedIds: ReadonlyMap<string, string>,
): ExecutionStep[] {
  const steps: ExecutionStep[] = [];
  const problems: string[] = [];
  for (const { id, stackName } of stacks) {
    const approved = approvedIds.get(stackName);
    if (approved === undefined) {
      problems.push(
        `${stackName}: Prepare exported no change set ID for it, so nothing for it was approved.`,
      );
      continue;
    }
    const described = cfn.describeChangeSet(stackName, changeSet);
    if (described === "not-found") {
      problems.push(
        `${stackName}: there is no change set ${changeSet}. It was never prepared, or the stack was updated since (executing any change set deletes a stack's other change sets).`,
      );
    } else if (described.ChangeSetId !== approved) {
      problems.push(
        `${stackName}: the change set ${changeSet} is ${String(described.ChangeSetId)}, not ${approved}, the one that was summarized and approved. Something replaced it after Prepare; nothing was executed.`,
      );
    } else if (hasNoChanges(described)) {
      steps.push({
        stack: id,
        stackName,
        run: "skip",
        reason: "no-changes",
        why: "no changes were prepared",
      });
    } else if (described.ExecutionStatus === "EXECUTE_COMPLETE") {
      steps.push({
        stack: id,
        stackName,
        run: "skip",
        reason: "deployed",
        why: `an earlier attempt of this run already executed ${changeSet}`,
      });
    } else if (
      described.Status === "CREATE_COMPLETE" &&
      described.ExecutionStatus === "AVAILABLE"
    ) {
      steps.push({ stack: id, stackName, run: "execute", changeSetId: approved });
    } else {
      problems.push(
        `${stackName}: the change set ${changeSet} is ${described.Status}/${described.ExecutionStatus}${described.StatusReason ? ` (${described.StatusReason})` : ""}, so it can't be executed.`,
      );
    }
  }
  const unknown = [...approvedIds.keys()].filter(
    (name) => !stacks.some((s) => s.stackName === name),
  );
  if (unknown.length > 0) {
    problems.push(
      `Prepare exported change sets for stacks this environment doesn't have: ${unknown.join(", ")}.`,
    );
  }
  if (problems.length > 0) {
    throw new Error(
      `the approved change sets can't be deployed:\n- ${problems.join("\n- ")}\n${deployedSoFar(steps)} ${RETRY_ADVICE}`,
    );
  }
  return steps;
}

/** Each stack's `terminationProtection` in the cloud assembly (false when unset). */
export function terminationProtection(manifestJson: string): Map<string, boolean> {
  const artifacts =
    (
      JSON.parse(manifestJson) as {
        artifacts?: Record<
          string,
          { type?: string; properties?: { stackName?: string; terminationProtection?: boolean } }
        >;
      }
    ).artifacts ?? {};
  const wanted = new Map<string, boolean>();
  for (const [id, artifact] of Object.entries(artifacts)) {
    if (artifact.type !== "aws:cloudformation:stack") continue;
    wanted.set(
      artifact.properties?.stackName ?? id,
      artifact.properties?.terminationProtection === true,
    );
  }
  return wanted;
}

/**
 * For a stack skipped because its change set had no changes, turns termination protection on when
 * the cloud assembly asks for it, as the CDK CLI does before it executes a change set, so that
 * turning protection on in the code takes effect even when nothing else changes. Only after the
 * approval, with the deploy role. It never turns protection off: refuseProtectionOff() stops the
 * deploy first, since that change is not in the approved summary.
 */
export function alignTerminationProtection(
  cfn: DeployCloudFormation,
  stackName: string,
  wanted: boolean,
): void {
  if (!wanted) return;
  const stack = cfn.describeStack(stackName);
  if (stack === "not-found") throw new Error(`${stackName}: the stack doesn't exist.`);
  if (stack.EnableTerminationProtection === true) return;
  console.log(`${stackName}: turning termination protection on.`);
  cfn.updateTerminationProtection(stackName, true);
}

/**
 * Throws, before anything is executed, when the cloud assembly would turn termination protection
 * off on a stack that has it. Turning it off isn't in the summary a person approved, and the CDK
 * CLI applies the assembly's setting when it executes a change set; so a person turns it off by
 * hand (`aws cloudformation update-termination-protection --no-enable-termination-protection`),
 * then retries.
 */
export function refuseProtectionOff(
  cfn: DeployCloudFormation,
  steps: readonly ExecutionStep[],
  wanted: ReadonlyMap<string, boolean>,
): void {
  const offending: string[] = [];
  for (const step of steps) {
    if (step.run === "skip" && step.reason === "deployed") continue;
    if (wanted.get(step.stackName) === true) continue;
    const stack = cfn.describeStack(step.stackName);
    if (stack !== "not-found" && stack.EnableTerminationProtection === true) {
      offending.push(step.stackName);
    }
  }
  if (offending.length > 0) {
    throw new Error(
      `the code turns termination protection off for ${offending.join(", ")}, which the approval didn't show. Nothing was executed. If that is intended, a person turns it off by hand in the environment's account (aws cloudformation update-termination-protection --no-enable-termination-protection --stack-name <stack>), then retries this action.`,
    );
  }
}

/**
 * Whether CloudFormation itself says the change set was executed and the stack ended in a
 * complete, non-rollback state. The CDK CLI can exit with an error after a successful execution
 * (for example when a read it makes afterwards fails), so the deploy's result is CloudFormation's.
 */
export function executedCleanly(
  cfn: DeployCloudFormation,
  stackName: string,
  changeSetId: string,
): boolean {
  const changeSet = cfn.describeChangeSet(stackName, changeSetId);
  if (changeSet === "not-found" || changeSet.ExecutionStatus !== "EXECUTE_COMPLETE") return false;
  const stack = cfn.describeStack(stackName);
  return (
    stack !== "not-found" &&
    ["CREATE_COMPLETE", "UPDATE_COMPLETE"].includes(stack.StackStatus ?? "")
  );
}

/** The message when executing a stack's change set fails, after `executed` succeeded. */
export function executionFailed(
  steps: readonly ExecutionStep[],
  executed: readonly string[],
  failed: string,
  changeSet: string,
): string {
  const after = steps.map((s) => s.stackName);
  const notYet = after
    .slice(after.indexOf(failed) + 1)
    .filter((name) => steps.some((s) => s.stackName === name && s.run === "execute"));
  return [
    `${failed}: executing ${changeSet} failed (see the stack's events above).`,
    deployedSoFar(steps, executed),
    notYet.length > 0 ? `Not deployed yet: ${notYet.join(", ")}.` : "",
    `If ${failed} rolled back, its change set can't be executed again: ${RETRY_ADVICE} If the build stopped for another reason (a timeout), "Retry failed actions" resumes: stacks already deployed are skipped.`,
  ]
    .filter((line) => line !== "")
    .join("\n");
}

/**
 * The `cdk deploy` arguments that execute one stack's existing change set, given by its ID (ARN):
 * the CDK CLI (2.1151.0, `executeExistingChangeSet`) describes the change set with this value and
 * executes the ChangeSetId it got back, so it can only execute that exact change set.
 */
export function executeArgs(
  cli: string,
  assembly: string,
  stack: string,
  changeSetId: string,
): string[] {
  return [
    cli,
    "deploy",
    "--app",
    assembly,
    "--method=execute-change-set",
    "--change-set-name",
    changeSetId,
    "--require-approval",
    "never",
    "--ci",
    "--no-notices",
    "--progress",
    "events",
    stack,
  ];
}

// --- The AWS CLI, in the pipeline ---------------------------------------------------------------

type Spawn = (
  command: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
) => { status: number; stdout: string; stderr: string };

const spawn: Spawn = (command, args, env) => {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    env: env ?? process.env,
    maxBuffer: 64 * 1024 * 1024,
  });
  return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
};

/**
 * CloudFormation through the AWS CLI, with temporary credentials of `roleArn` (assumed once with
 * the CodeBuild role's own credentials). The credentials stay in this process and its children:
 * the CDK CLI, which this script starts with its own environment, never gets them. `hint` is
 * added to the error when the role can't be assumed.
 */
export function awsCloudFormation(
  roleArn: string,
  region: string,
  run: Spawn = spawn,
  hint?: string,
): ChangeSetWriter & DeployCloudFormation {
  const assumed = run("aws", [
    "sts",
    "assume-role",
    "--role-arn",
    roleArn,
    "--role-session-name",
    "launchway-change-sets",
    "--output",
    "json",
  ]);
  if (assumed.status !== 0) {
    throw new Error(
      `could not assume ${roleArn}: ${assumed.stderr.trim()}${hint !== undefined ? `\n${hint}` : ""}`,
    );
  }
  const credentials = (
    JSON.parse(assumed.stdout) as {
      Credentials: { AccessKeyId: string; SecretAccessKey: string; SessionToken: string };
    }
  ).Credentials;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AWS_ACCESS_KEY_ID: credentials.AccessKeyId,
    AWS_SECRET_ACCESS_KEY: credentials.SecretAccessKey,
    AWS_SESSION_TOKEN: credentials.SessionToken,
    AWS_REGION: region,
    AWS_DEFAULT_REGION: region,
  };
  const cfn = (args: readonly string[]) => run("aws", ["cloudformation", ...args], env);
  return {
    describeStack(stackName) {
      const result = cfn(["describe-stacks", "--stack-name", stackName, "--output", "json"]);
      if (result.status !== 0) {
        if (/does not exist/.test(result.stderr)) return "not-found";
        throw new Error(`describe-stacks ${stackName}: ${result.stderr.trim()}`);
      }
      const stack = (JSON.parse(result.stdout) as { Stacks?: StackDescription[] }).Stacks?.[0];
      return stack ?? "not-found";
    },
    createChangeSet(input) {
      const result = cfn([
        "create-change-set",
        "--cli-input-json",
        JSON.stringify(input),
        "--output",
        "json",
      ]);
      if (result.status !== 0) {
        throw new Error(
          `create-change-set ${input.StackName}/${input.ChangeSetName}: ${result.stderr.trim()}`,
        );
      }
      const id = (JSON.parse(result.stdout) as { Id?: string }).Id;
      if (id === undefined || id === "") {
        throw new Error(`create-change-set ${input.StackName}/${input.ChangeSetName}: no Id.`);
      }
      return id;
    },
    updateTerminationProtection(stackName, enable) {
      const result = cfn([
        "update-termination-protection",
        "--stack-name",
        stackName,
        enable ? "--enable-termination-protection" : "--no-enable-termination-protection",
        "--output",
        "json",
      ]);
      if (result.status !== 0) {
        throw new Error(`update-termination-protection ${stackName}: ${result.stderr.trim()}`);
      }
    },
    describeChangeSet(stackName, changeSet) {
      let merged: ChangeSetDescription | undefined;
      let nextToken: string | undefined;
      do {
        const result = run(
          "aws",
          [
            "cloudformation",
            "describe-change-set",
            "--stack-name",
            stackName,
            "--change-set-name",
            changeSet,
            "--output",
            "json",
            ...(nextToken !== undefined ? ["--next-token", nextToken] : []),
          ],
          env,
        );
        if (result.status !== 0) {
          // ChangeSetNotFound, or a stack that doesn't exist (ValidationError "does not exist").
          if (/ChangeSetNotFound|does not exist/.test(result.stderr)) return "not-found";
          throw new Error(`describe-change-set ${stackName}/${changeSet}: ${result.stderr.trim()}`);
        }
        const page = JSON.parse(result.stdout) as ChangeSetDescription;
        merged =
          merged === undefined
            ? page
            : { ...merged, Changes: [...(merged.Changes ?? []), ...(page.Changes ?? [])] };
        nextToken = page.NextToken;
      } while (nextToken !== undefined);
      return merged;
    },
  };
}

/** `unit=` and `commit=` from the Build action's `build-info.txt`. */
export function readBuildInfo(text: string): { unit: string; commit: string } {
  const value = (key: string) =>
    new RegExp(`^${key}=(.*)$`, "m").exec(text)?.[1]?.trim() ?? "unknown";
  return { unit: value("unit"), commit: value("commit") };
}

/** Said when the change-set role can't be assumed: the account setup may not be deployed. */
export const CHANGE_SET_ROLE_HINT =
  "The change-set role is created by the account setup (platform/accounts). If this account doesn't have it yet, a person runs pnpm account:deploy <environment> first. See platform/pipelines/README.md, Approvals.";

/** The role each command uses: Prepare's commands the change-set role, Deploy the deploy role. */
export function roleVariable(command: string): "CHANGE_SET_ROLE_ARN" | "DEPLOY_ROLE_ARN" {
  return command === "execute" ? "DEPLOY_ROLE_ARN" : "CHANGE_SET_ROLE_ARN";
}

function main(argv: readonly string[]): number {
  const [command, assembly, account, region, changeSet, last] = argv;
  if (command === "name" && assembly !== undefined && account !== undefined) {
    console.log(changeSetName(assembly, account));
    return 0;
  }
  if (
    (command !== "prepare" && command !== "summarize" && command !== "execute") ||
    [assembly, account, region, changeSet, last].some((a) => a === undefined)
  ) {
    console.error(
      "usage: node change-sets.ts name      <pipeline execution ID> <CodeBuild build number>\n" +
        "       node change-sets.ts prepare   <cdk.out> <account> <region> <change set> <cdk CLI>\n" +
        "       node change-sets.ts summarize <cdk.out> <account> <region> <change set> <out folder>\n" +
        "       node change-sets.ts execute   <cdk.out> <account> <region> <change set> <cdk CLI>",
    );
    return 2;
  }
  const variable = roleVariable(command);
  const roleArn = process.env[variable];
  if (roleArn === undefined || roleArn === "") throw new Error(`${variable} is not set.`);
  const manifestPath = path.join(assembly as string, "manifest.json");
  const manifestJson = readFileSync(manifestPath, "utf8");
  const info = readBuildInfo(
    existsSync("build-info.txt") ? readFileSync("build-info.txt", "utf8") : "",
  );

  if (command === "prepare") {
    return prepare(
      {
        assembly: assembly as string,
        account: account as string,
        region: region as string,
        changeSet: changeSet as string,
        cli: last as string,
        changeSetRoleArn: roleArn,
        description: `Launchway: ${info.unit} at ${info.commit}, ${process.env.TARGET_NAME ?? "unknown"}. Prepared for approval; executed only by the Deploy after it.`,
      },
      {
        cfn: awsCloudFormation(roleArn, region as string, spawn, CHANGE_SET_ROLE_HINT),
        readAssemblyFile: (file) => readFileSync(path.join(assembly as string, file), "utf8"),
        writeManifest: (json) => writeFileSync(manifestPath, json),
        runNode: (args) => spawnSync("node", args, { stdio: "inherit" }).status ?? 1,
      },
    );
  }

  const stacks = orderedStacks(manifestJson, account as string, region as string);

  if (command === "summarize") {
    const cfn = awsCloudFormation(roleArn, region as string, spawn, CHANGE_SET_ROLE_HINT);
    const summary = summarize(
      cfn,
      stacks,
      {
        ...info,
        environment: process.env.TARGET_NAME ?? "unknown",
        account: account as string,
        region: region as string,
      },
      changeSet as string,
      new Date(),
    );
    console.log(renderSummary(summary));
    mkdirSync(last as string, { recursive: true });
    writeFileSync(path.join(last as string, "summary.b64"), encodeSummary(summary));
    writeFileSync(path.join(last as string, "totals.txt"), totals(summary.stacks));
    writeFileSync(path.join(last as string, "ids.txt"), formatChangeSetIds(summary.stacks));
    return 0;
  }

  // execute: only this run's change sets, and only the ones Prepare summarized.
  const executionId = process.env.PIPELINE_EXECUTION_ID ?? "";
  if (!belongsToExecution(changeSet as string, executionId)) {
    throw new Error(
      `the change set ${changeSet} is not one of this pipeline execution (${executionId}).`,
    );
  }
  const approvedIds = parseChangeSetIds(process.env.CHANGE_SET_IDS ?? "");
  const cfn = awsCloudFormation(roleArn, region as string);
  const steps = planExecution(cfn, stacks, changeSet as string, approvedIds);
  const protection = terminationProtection(manifestJson);
  refuseProtectionOff(cfn, steps, protection);
  const executed: string[] = [];
  for (const step of steps) {
    if (step.run === "skip") {
      console.log(`${step.stackName}: ${step.why}, nothing to deploy.`);
      if (step.reason === "no-changes") {
        alignTerminationProtection(cfn, step.stackName, protection.get(step.stackName) ?? false);
      }
      continue;
    }
    console.log(
      `${step.stackName}: executing the approved change set ${changeSet} (${step.changeSetId}).`,
    );
    // The CDK CLI uses the CodeBuild role's own credentials and assumes the deploy role itself.
    const result = spawnSync(
      "node",
      executeArgs(last as string, assembly as string, step.stack, step.changeSetId),
      { stdio: "inherit" },
    );
    if (result.status !== 0 && !executedCleanly(cfn, step.stackName, step.changeSetId)) {
      console.error(executionFailed(steps, executed, step.stackName, changeSet as string));
      return 1;
    }
    if (result.status !== 0) {
      console.log(
        `${step.stackName}: the CDK CLI exited with ${result.status} after CloudFormation finished, but the change set was executed and the stack is complete, so it counts as deployed.`,
      );
    }
    executed.push(step.stackName);
  }
  return 0;
}

if (import.meta.main) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`change-sets: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
