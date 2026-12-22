# 0003. The compute pipeline steps run on

- Status: Accepted
- Date: 2026-12-21

## Context

Every pipeline action (Build, Prepare, Deploy) ran on CodeBuild EC2, ARM small
(`BUILD_GENERAL1_SMALL`, 2 vCPUs, 4 GiB): $0.0034 a minute, billed by the minute rounded up,
with 100 free minutes a month. CodeBuild's Lambda MicroVM compute (`ARM_LAMBDA_MICROVM`) is
billed by the second, with a 60-second minimum, at $0.0000332333 per vCPU-second and $0.0000044
per GB-second: the base size for the whole step, and up to 4 times the base only while the step
uses it. It has no free tier.

Measured on EC2: Build steps do 50 to 65 seconds of CPU-bound work (2 to 4 seconds to start);
deploy steps take 10 to 75 seconds (one took 340), mostly waiting on CloudFormation. A deploy
step on the smallest MicroVM (0.25 vCPU, 0.5 GiB) costs $0.00063 a minute of base, against
$0.0034 for each started minute on EC2. A Build on MicroVM would need about 2 vCPUs all the
time, which costs more than EC2.

Options considered: keep EC2 everywhere; move every step to MicroVM; choose the compute per
step and per deploy unit, with a repository default.

## Decision

- Each step's compute is one of a small set of names: `arm-small` (EC2, as before) and
  `microvm-512mb`, `microvm-1gb`, `microvm-2gb`, `microvm-4gb`, `microvm-8gb` (the
  `BUILD_MICROVM_BASE_*` compute types).
- The repository default lives in `platform/config/environments.ts`
  (`pipelines.compute`, with `build` and `deploy`) and stays `arm-small` for both until the trial
  shows MicroVM works. `build` is the Build action; `deploy` is every action that deploys to an
  environment (Deploy, and Prepare where an approval follows).
- A deploy unit overrides it in its own `package.json`:
  `"launchway": { "compute": { "build"?: …, "deploy"?: … } }`. Discovery validates the names and
  fails with the valid ones. Removing the key switches the unit back.
- Trial: `invoice-worker-infra` deploys on `microvm-512mb`. Its deploy runs the CDK CLI on a
  `cdk.out` (about 290 MB of memory measured locally), within the 0.5 GiB base, with bursts up
  to 2 GiB and 1 vCPU.

## Consequences

- Deploy steps can cost about a fifth of what they cost on EC2, once the account uses more than
  the 100 free EC2 minutes a month; below that, EC2 is free and MicroVM is not.
- A project that doesn't work on MicroVM goes back to EC2 with a one-line change in its own
  `package.json`.
- aws-cdk-lib has no MicroVM types yet: the pipelines app overrides three properties of the
  CloudFormation resource, and CDK's built-in validation warns (`W3030`) about the values it
  doesn't know. Remove the override when aws-cdk-lib supports MicroVM.
- MicroVM refuses local caches, VPCs, batch builds and custom images. The pipelines use none of
  them; a change that adds one must keep such units on `arm-small`.
- Next: run the trial in staging, compare the deploy's duration and billed cost with earlier
  runs, check that `aws` (used by Prepare and by Deploy after an approval) is on the MicroVM
  image before a unit with an approval uses it, then accept this record and decide whether
  `deploy` defaults to a MicroVM size.

## Well-Architected pillar favoured

Cost optimization, over operational simplicity: two kinds of compute to understand, and an
override of CDK's types to keep until aws-cdk-lib catches up.

## Trial result (December 2026)

invoice-worker's deploy steps ran on `microvm-512mb` in staging and prod. Every run succeeded;
the image has bash, curl, tar, sha256sum and the AWS CLI 2.43. A deploy without changes took
49 s (48 s median on `arm-small`); the first prod deploy, which created the stack including a
function in the VPC, took 332 s against 340 s for the same creation in staging on `arm-small`,
at about $0.0035 of base capacity instead of $0.0204 (6 billed minutes). So `microvm-512mb`
became the default for deploy steps (platform/config `pipelines.compute.deploy`); builds stay
on `arm-small`. A unit switches back with `launchway.compute.deploy` in its infra package.json.
