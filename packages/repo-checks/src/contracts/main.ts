// `pnpm check:contracts [--base <ref>]`: fails on breaking changes to OpenAPI documents and
// event schemas, compared with the base commit (docs/design.md section 6).
import { execFileSync } from "node:child_process";
import path from "node:path";
import { parseArgs } from "node:util";
import { findRepoRoot } from "@launchway/config";
import { checkContracts, isCI } from "./check.ts";
import { BaseNotFoundError } from "./git.ts";
import { OasdiffMissingError, oasdiffPath } from "./openapi.ts";

const { values } = parseArgs({
  options: { base: { type: "string" }, root: { type: "string" } },
});

function gitTopLevel(cwd: string): string {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return cwd;
  }
}

const root = gitTopLevel(path.resolve(values.root ?? process.cwd()));
// The repository the command runs in, where install-oasdiff.sh puts the binary.
const toolsRepo = findRepoRoot(process.cwd());

try {
  const report = await checkContracts({
    root,
    base: values.base,
    oasdiff: oasdiffPath(toolsRepo),
    requireBase: isCI(process.env.CI),
  });
  for (const note of report.notes) console.log(`check:contracts: ${note}`);
  for (const warning of report.warnings) console.warn(`warning: ${warning}`);
  if (report.errors.length === 0) {
    console.log("check:contracts: no breaking changes to API or event contracts.");
  } else {
    console.error(`\ncheck:contracts: ${report.errors.length} problem(s):\n`);
    for (const error of report.errors) console.error(`- ${error}`);
    process.exitCode = 1;
  }
} catch (error) {
  if (error instanceof BaseNotFoundError || error instanceof OasdiffMissingError) {
    console.error(`check:contracts: ${error.message}`);
    process.exitCode = 1;
  } else {
    throw error;
  }
}
