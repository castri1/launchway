/**
 * The CodeBuild compute of each pipeline compute name of platform/config (README.md, "Compute").
 *
 * `arm-small` is CodeBuild's EC2 ARM small with the standard Amazon Linux 2023 image, built with
 * aws-cdk-lib's own types. The `microvm-*` names are Lambda MicroVM, which aws-cdk-lib (2.279.0)
 * has no types for: the project is built as `arm-small` and its `Environment` type, compute type
 * and image are then overridden on the CloudFormation resource (whose schema takes them as
 * strings). The strings are those of
 * https://docs.aws.amazon.com/codebuild/latest/userguide/lambda-microvm.html,
 * https://docs.aws.amazon.com/codebuild/latest/userguide/build-env-ref-compute-types.html and
 * https://docs.aws.amazon.com/codebuild/latest/userguide/lambda-microvm-compute-images.html.
 *
 * MicroVM refuses local caching, VPCs, EFS, batch builds, custom images, compute
 * configurations, debug sessions and timeouts over 8 hours. The pipeline projects use none of
 * them: no cache (`NO_CACHE`), no VPC, single builds, a CodeBuild-managed image, one hour.
 */
import type { PipelineCompute } from "@launchway/config";
import { ComputeType, LinuxArmBuildImage } from "aws-cdk-lib/aws-codebuild";

/** The image and size of `arm-small`: ARM (Graviton) Linux small, Amazon Linux 2023. */
export const BUILD_IMAGE = LinuxArmBuildImage.AMAZON_LINUX_2023_STANDARD_4_0;
export const BUILD_COMPUTE = ComputeType.SMALL;

/** The environment type of every Lambda MicroVM build (ARM only). */
export const MICROVM_ENVIRONMENT_TYPE = "ARM_LAMBDA_MICROVM";

/**
 * The Lambda MicroVM image: Amazon Linux 2023, aarch64, runs as root. The tag picks the image's
 * own Node.js; the actions install their own anyway (`install-toolchain.sh`), at `.node-version`.
 */
export const MICROVM_IMAGE = "aws/codebuild/amazonlinux-aarch64-lambda-microvm-standard:nodejs26";

/** The CodeBuild environment a MicroVM compute name overrides the project's with. */
export interface MicroVmEnvironment {
  readonly type: typeof MICROVM_ENVIRONMENT_TYPE;
  /** Names the base memory; the build can scale up to 4 times its base vCPUs and memory. */
  readonly computeType: string;
  readonly image: string;
}

/** The MicroVM compute type of each size: base memory, base vCPUs, peak (4×) and disk. */
const MICROVM_COMPUTE_TYPES: Record<Exclude<PipelineCompute, "arm-small">, string> = {
  "microvm-512mb": "BUILD_MICROVM_BASE_512MB", // 0.5 GiB, 0.25 vCPU; peak 2 GiB, 1 vCPU; 10 GB disk
  "microvm-1gb": "BUILD_MICROVM_BASE_1GB", // 1 GiB, 0.5 vCPU; peak 4 GiB, 2 vCPUs; 16 GB disk
  "microvm-2gb": "BUILD_MICROVM_BASE_2GB", // 2 GiB, 1 vCPU; peak 8 GiB, 4 vCPUs; 32 GB disk
  "microvm-4gb": "BUILD_MICROVM_BASE_4GB", // 4 GiB, 2 vCPUs; peak 16 GiB, 8 vCPUs; 64 GB disk
  "microvm-8gb": "BUILD_MICROVM_BASE_8GB", // 8 GiB, 4 vCPUs; peak 32 GiB, 16 vCPUs; 128 GB disk
};

/** The MicroVM sizes, smallest first. */
const MICROVM_SIZES = Object.keys(MICROVM_COMPUTE_TYPES) as Exclude<PipelineCompute, "arm-small">[];

/** The CodeBuild compute type of a compute name, such as `BUILD_MICROVM_BASE_512MB`. */
export function codeBuildComputeType(compute: PipelineCompute): string {
  return compute === "arm-small" ? BUILD_COMPUTE : MICROVM_COMPUTE_TYPES[compute];
}

/**
 * What a step that ran out of memory or disk, or missed a tool, on `compute` can switch to, as
 * the end of "set launchway.compute.<step> to …": a larger MicroVM size, or `arm-small`, whose
 * standard image has more tools. From `arm-small`, the MicroVM sizes with at least its memory,
 * vCPUs and disk at base.
 */
export function computeAlternatives(compute: PipelineCompute): string {
  if (compute === "arm-small") return "a larger size (microvm-4gb or microvm-8gb)";
  const larger = MICROVM_SIZES.slice(MICROVM_SIZES.indexOf(compute) + 1);
  if (larger.length === 0) return `arm-small (${compute} is the largest MicroVM size)`;
  return `a larger size (${orList(larger)}) or arm-small`;
}

/** `a`, `a or b`, `a, b or c`. */
function orList(items: readonly string[]): string {
  return items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} or ${items.at(-1)}`;
}

/** The MicroVM environment of a compute name, or undefined for `arm-small` (EC2). */
export function microVmEnvironment(compute: PipelineCompute): MicroVmEnvironment | undefined {
  if (compute === "arm-small") return undefined;
  return {
    type: MICROVM_ENVIRONMENT_TYPE,
    computeType: MICROVM_COMPUTE_TYPES[compute],
    image: MICROVM_IMAGE,
  };
}
