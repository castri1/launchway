// `pnpm check:lockfiles`: where dependencies come from (docs/design.md section 6, "Security",
// "Supply chain"). Every package in pnpm-lock.yaml comes from the npm registry with an integrity
// hash and no setting points pnpm at another registry, every package in uv.lock from PyPI (with
// hashed files) or a folder of the repository, `link:` dependencies
// point at workspace packages, and no workspace package takes the name of a package installed
// from a registry.
import { findRepoRoot } from "@launchway/config";
import { checkLockfiles } from "./check.ts";

const result = await checkLockfiles(findRepoRoot(process.cwd()));

if (result.problems.length === 0) {
  console.log(
    `check:lockfiles: ${result.checked.join(" and ")} come only from the npm registry, PyPI and this repository; no setting points pnpm at another registry; no workspace package (${result.workspacePackages}) takes the name of a package installed from a registry.`,
  );
} else {
  console.error(`check:lockfiles: ${result.problems.length} problem(s):\n`);
  for (const problem of result.problems) console.error(`- ${problem}`);
  console.error(
    "\nIf a dependency really needs another source (a fork, a git commit, another registry), that is a decision for the platform owners: ask them, and record it in docs/decisions/.",
  );
  process.exitCode = 1;
}
