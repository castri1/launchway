// Run before every test file. An app made without an `outdir` synthesizes into a new temporary
// `cdk.out…` folder, which CDK removes when the process exits; Vitest stops its workers before
// that happens, so remove them after each test file instead.
import { CloudAssembly } from "aws-cdk-lib/cx-api";
import { afterAll } from "vitest";

afterAll(() => CloudAssembly.cleanupTemporaryDirectories());
