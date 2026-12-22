# 0004. Prepare change sets with a role that can't deploy

- Status: Accepted
- Date: 2026-12-21

## Context

An environment that needs approval (prod, or one with `approvalBefore`) runs `Prepare`, `Approve`
and `Deploy` in one pipeline stage. `Prepare` ran `cdk deploy --method=prepare-change-set`,
which assumes the target account's CDK deploy role (`cdk-hnb659fds-deploy-role-<account>-<region>`).
That role can execute change sets and create, update and delete stacks. `Prepare` runs code from
the commit's build output, so a compromised dependency or a bug could change prod before anyone
approved. The CDK CLI's prepare path (2.1151.0) also changes things on its own before the
approval: it deletes a stack in `ROLLBACK_COMPLETE`, deletes a stack whose template has no
resources, and aligns termination protection. Two security reviews flagged this; it had to be
fixed before the first prod deploy.

Options considered:

1. Keep `cdk deploy --method=prepare-change-set`, but point the cloud assembly's
   `assumeRoleArn` at a restricted role. The CDK CLI would still try to delete failed or empty
   stacks and to change termination protection; with the restricted role those calls fail, so
   preparing a new stack with termination protection (every prod stack) would fail, and the
   errors would be AccessDenied instead of instructions.
2. Let `Prepare` create the change sets itself with a restricted role, and publish the assets
   with the CDK CLI's `publish-assets`. More code in `scripts/change-sets.ts`, but every call
   before the approval is one we chose.
3. Prepare with the deploy role, and rely on the approval. Rejected: then code from the build
   output could change the environment before anyone approved.

## Decision

- Every environment account gets a **change-set role**, `platform-change-sets`, from the account
  setup (platform/accounts, stack `platform-change-sets`). It may create and describe change sets
  made with the CDK CloudFormation execution role (no condition on their name: CloudFormation
  didn't supply `cloudformation:ChangeSetName` on the first real Prepare), read stacks and templates,
  pass only the execution role to CloudFormation, read the CDK bootstrap version parameter and
  the CDK assets bucket's objects. It may **not delete** a change set. One explicit Deny with
  `NotAction` set to exactly those actions (and `kms:Decrypt`, denied by a second statement
  unless through S3) forbids everything else, whatever is attached later. Only devops roles
  under the IAM path `/pipeline-prepare/<env>/` may assume it.
- `Prepare` no longer runs `cdk deploy` (option 2). Its CodeBuild role, created under that path,
  may assume only the change-set role and the file publishing role. `change-sets.ts prepare`
  reads the stacks and refuses, before anything else, a stack in `ROLLBACK_COMPLETE` or
  `ROLLBACK_FAILED` or a template without resources, saying that a person must delete the stack;
  it runs `cdk publish-assets` (file publishing role; the cloud assembly's `assumeRoleArn` set to
  the change-set role in Prepare's copy, for the CLI's reads); then it creates each change set
  with the request the CDK CLI makes (template URL, capabilities, execution role, tags,
  notification topics, previous parameter values, nested stacks, CREATE or UPDATE).
- A change set is named `launchway-<pipeline execution ID>-<Prepare build number>`, new for
  every attempt, and Prepare never deletes or replaces one: if the name exists, it stops. Every
  unit's Prepare shares the role, so without this one unit's Prepare could delete another unit's
  pending change set and create its own under the same name.
- **Deploy executes by ID.** Prepare exports each stack's change set ID (ARN) in the summary and
  in the output variable `CHANGE_SET_IDS`; `release:approve` refuses unless the two agree and
  the name belongs to the run. Deploy (with the deploy role) refuses unless every stack's live
  `ChangeSetId` equals the exported one, then gives the CDK CLI the ARN
  (`--change-set-name <ARN>`): the CLI describes that change set and executes the `ChangeSetId` it
  got back (2.1151.0, `executeExistingChangeSet`), so no change set of the same name can be
  executed in its place.
- Termination protection is set only after the approval: the CDK CLI's `execute-change-set`
  aligns it before executing, and for a stack without changes (which Deploy skips) `execute`
  turns it on itself when the code asks. The pipeline never turns it off: the approved summary
  doesn't show that change, so Deploy stops before executing anything when the code would turn
  it off on a protected stack, and a person does it by hand. `Deploy` keeps the deploy role.
- Whether an account has the role is recorded in platform/config as the environment's
  `accountSetupVersion` (1 = the change-set role), which a person raises after
  `pnpm account:deploy <env>`. Pipelines **stop before** an environment that needs approval
  while it is below 1, as they do before a placeholder account, and synthesis prints what to
  run. They don't fail synthesis: `account:deploy` only runs from `main` with real account IDs,
  so a failure would block the pull request that fills in prod's account ID.

## Consequences

- **What the approval guarantees:** nothing changes in an environment that needs approval before
  a person approves (the most a build output can do there before then is create change sets and
  write to the CDK assets bucket), and what runs after it is exactly the change set that was
  summarized, checked by ID. It does **not** protect against a compromised build of the same
  unit: that build's `Deploy` runs its own code with the deploy role after the approval.
- **Remaining gap:** the file publishing role can overwrite objects in the assets bucket. Lambda
  code is read from the bucket when a change set is executed, so a malicious `Prepare` (or
  another unit's step for the same account) could replace code an approved change set refers to.
  Checking those objects before executing, or pinning S3 object versions, would close it.
- Units share the role, so one unit's Prepare can still create change sets on another unit's
  stacks, or take the name another unit's next attempt would use (making that Prepare stop). It
  can't make another unit's Deploy execute them.
- Template parameters of type `AWS::SSM::Parameter::Value<…>` are resolved when the change set
  is created (by CloudFormation, with the execution role) and their values are visible in
  DescribeChangeSet to whoever can describe it. Low impact: secrets live in Secrets Manager.
- **Not tested against AWS yet:** change sets of nested stacks (no unit has nested stacks
  today), the `cloudformation:RoleArn` condition, and whether
  CloudFormation reads the template with the caller's credentials. The first Prepare in an
  account shows them.
- cfn-lint (some versions) reports E3050 on pipelines with approvals: a false positive, since the
  policy attached to a Prepare role refers to it by name, which doesn't include its IAM path.
- `Prepare` depends on the CDK CLI's `publish-assets`, an unstable command
  (`--unstable=publish-assets`), on reproducing the CLI's CreateChangeSet request, and on the CLI
  accepting a change set ARN as `--change-set-name`. The tests pin what they can; a CDK CLI
  upgrade must re-check `FullCloudFormationDeployment`, `executeExistingChangeSet` and
  `publishAssets`.
- Every environment account needs `pnpm account:deploy <env>` once, then `accountSetupVersion: 1`
  in platform/config. For prod: fill in its account, bootstrap and deploy it, then raise the
  version; only then do the pipelines get a `prod` stage.
- A stack whose first creation failed is no longer cleaned up by the pipeline: a person deletes
  it. Prepare says so, with the command.
- "Retry all actions" leaves the earlier attempt's change sets behind, unused; CloudFormation
  deletes a stack's other change sets when one is executed.
- No cost: IAM roles are free.

## Well-Architected pillar favoured

Security (least privilege before the approval, a deploy that can't happen unapproved, and only
the approved change set executed), over
operational excellence: a person must deploy each account's setup once and delete failed stacks
by hand.
