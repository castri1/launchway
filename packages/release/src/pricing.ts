/**
 * What a pipeline step costs on each CodeBuild compute, for `pnpm release:compute`. Every price is
 * here, in one place, with its date and source. They are the prices of us-east-1, the only region
 * the repository uses today; the report says so when the devops account is in another region.
 *
 * Source: https://aws.amazon.com/codebuild/pricing/ (on-demand EC2 and Lambda MicroVM), read in
 * December 2026, and platform/pipelines/README.md, "Compute". No Pricing API and no Cost Explorer
 * (Cost Explorer charges per request): these are estimates from the build records, not the bill.
 */
import type { PipelineCompute } from "@launchway/config";

/** The date and source of every price below. */
export const PRICES_AS_OF = "December 2026";
export const PRICES_SOURCE = "https://aws.amazon.com/codebuild/pricing/";
export const PRICES_REGION = "us-east-1";

/** EC2 ARM small (`ARM_CONTAINER`, `BUILD_GENERAL1_SMALL`): dollars per started minute. */
export const ARM_SMALL_PER_MINUTE = 0.0034;
/** EC2 ARM medium (`BUILD_GENERAL1_MEDIUM`): dollars per started minute. Not a pipeline compute yet. */
export const ARM_MEDIUM_PER_MINUTE = 0.007;
/** Free EC2 minutes a month, shared by every general1.small and arm1.small build in the account. */
export const EC2_FREE_MINUTES_PER_MONTH = 100;

/** Lambda MicroVM: dollars per vCPU-second and per GiB-second of the base size. No free tier. */
export const MICROVM_PER_VCPU_SECOND = 0.0000332333;
export const MICROVM_PER_GB_SECOND = 0.0000044;
/** Lambda MicroVM bills by the second, at least this many seconds a build. */
export const MICROVM_MINIMUM_SECONDS = 60;

/** The base vCPUs and memory (GiB) of each MicroVM size; a build may burst to 4 times them. */
export const MICROVM_SIZES: Readonly<
  Record<Exclude<PipelineCompute, "arm-small">, { vcpus: number; gib: number }>
> = {
  "microvm-512mb": { vcpus: 0.25, gib: 0.5 },
  "microvm-1gb": { vcpus: 0.5, gib: 1 },
  "microvm-2gb": { vcpus: 1, gib: 2 },
  "microvm-4gb": { vcpus: 2, gib: 4 },
  "microvm-8gb": { vcpus: 4, gib: 8 },
};

export type MicroVmCompute = keyof typeof MICROVM_SIZES;

/**
 * What a build ran on, as CodeBuild records it: a pipeline compute name when the type and compute
 * type are one (packages/pipelines/src/compute.ts), otherwise `<type>/<computeType>` as is.
 */
export type ComputeLabel = PipelineCompute | "arm-medium" | (string & {});

const MICROVM_COMPUTE_TYPES: Readonly<Record<string, MicroVmCompute>> = {
  BUILD_MICROVM_BASE_512MB: "microvm-512mb",
  BUILD_MICROVM_BASE_1GB: "microvm-1gb",
  BUILD_MICROVM_BASE_2GB: "microvm-2gb",
  BUILD_MICROVM_BASE_4GB: "microvm-4gb",
  BUILD_MICROVM_BASE_8GB: "microvm-8gb",
};

/** The compute name of a CodeBuild environment type and compute type. */
export function computeOf(type: string | undefined, computeType: string | undefined): ComputeLabel {
  if (type === "ARM_CONTAINER" && computeType === "BUILD_GENERAL1_SMALL") return "arm-small";
  if (type === "ARM_CONTAINER" && computeType === "BUILD_GENERAL1_MEDIUM") return "arm-medium";
  if (type === "ARM_LAMBDA_MICROVM" && computeType !== undefined) {
    const size = MICROVM_COMPUTE_TYPES[computeType];
    if (size !== undefined) return size;
  }
  return `${type ?? "?"}/${computeType ?? "?"}`;
}

export function isMicroVm(compute: ComputeLabel): compute is MicroVmCompute {
  return Object.hasOwn(MICROVM_SIZES, compute);
}

/** Whether the compute is billed by the started minute on EC2 (and counts against the free minutes). */
export function isEc2(compute: ComputeLabel): compute is "arm-small" | "arm-medium" {
  return compute === "arm-small" || compute === "arm-medium";
}

/** The minutes EC2 bills for a build: every started minute. */
export function ec2BilledMinutes(seconds: number): number {
  return Math.ceil(Math.max(0, seconds) / 60);
}

/** The seconds MicroVM bills for a build: whole seconds, at least 60. */
export function microVmBilledSeconds(seconds: number): number {
  return Math.max(MICROVM_MINIMUM_SECONDS, Math.ceil(Math.max(0, seconds)));
}

/** MicroVM's price of one second of a size's base. */
export function microVmPerSecond(size: MicroVmCompute): number {
  const { vcpus, gib } = MICROVM_SIZES[size];
  return vcpus * MICROVM_PER_VCPU_SECOND + gib * MICROVM_PER_GB_SECOND;
}

/**
 * The estimated cost of one build of `seconds` on a compute, before any free minutes; undefined for
 * a compute without a price here. MicroVM is priced at its base size: burst above it (up to 4×) is
 * billed only while used and is not in the build record, so it is not included.
 */
export function buildCost(compute: ComputeLabel, seconds: number): number | undefined {
  if (compute === "arm-small") return ec2BilledMinutes(seconds) * ARM_SMALL_PER_MINUTE;
  if (compute === "arm-medium") return ec2BilledMinutes(seconds) * ARM_MEDIUM_PER_MINUTE;
  if (isMicroVm(compute)) return microVmBilledSeconds(seconds) * microVmPerSecond(compute);
  return undefined;
}

/** The middle value (the mean of the two middle ones for an even count), or undefined for none. */
export function median(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[middle] as number)
    : ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2;
}

/** The next larger MicroVM size, then `arm-small` after the largest. */
export function nextCompute(size: MicroVmCompute): PipelineCompute {
  const sizes = Object.keys(MICROVM_SIZES) as MicroVmCompute[];
  return sizes[sizes.indexOf(size) + 1] ?? "arm-small";
}
