/**
 * Builds every package and packs it with `pnpm pack` into a new folder, for
 * `node dev/release/publish.ts publish` (decision 0009). The publish workflow runs it in its
 * verify job, after `pnpm check` and `pnpm e2e`, and hands the folder to the publish job.
 *
 *   node dev/release/pack.ts <out-dir>
 *
 * <out-dir> must not exist or be empty. Builds and packs exactly as `pnpm check:packages` does
 * (pnpm applies publishConfig and turns `catalog:` and `workspace:*` into the version).
 *
 * Then it scans the tarballs with the general rules only (dev/private-values.ts, scanTarball: only
 * regular UTF-8 files and folders under package/, no unknown account ID, real email address or
 * stray GitHub owner) and copies nothing if one fails. It never reads LAUNCHWAY_PRIVATE_VALUES,
 * and takes it out of the environment of everything it runs: the exact list is checked by
 * dev/release/scan.ts, in publish.yml's scan job, which builds nothing.
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildAndPack, findPackages } from "../check-packages.ts";
import {
  CheckFailure,
  launchwayRepository,
  PRIVATE_VALUES_VARIABLE,
  type ScanRules,
  scanRules,
  scanTarball,
} from "../private-values.ts";
import { lockstepVersion } from "./versions.ts";

function main(argv: readonly string[]): number {
  const [out, ...rest] = argv;
  if (out === undefined || rest.length > 0 || out.startsWith("-")) {
    console.error("Usage: node dev/release/pack.ts <out-dir>");
    return 2;
  }
  // The private values are never this process's: scan.ts checks them, in a job that builds
  // nothing. They stay out of the build too.
  delete process.env[PRIVATE_VALUES_VARIABLE];
  let rules: ScanRules;
  try {
    rules = scanRules(launchwayRepository(), false, {}, () => {});
  } catch (error) {
    if (!(error instanceof CheckFailure)) throw error;
    console.error(`pack: ${error.message}`);
    return 1;
  }
  const target = path.resolve(out);
  if (existsSync(target) && readdirSync(target).length > 0) {
    console.error(`pack: ${target} is not empty.`);
    return 1;
  }
  const lockstep = lockstepVersion(path.resolve(import.meta.dirname, "..", ".."));
  if ("problems" in lockstep) {
    console.error(`pack: the packages do not share one version:\n${lockstep.problems.join("\n")}`);
    return 1;
  }

  const work = mkdtempSync(path.join(tmpdir(), "launchway-pack-"));
  try {
    const packages = findPackages();
    buildAndPack(packages, work);
    const problems = packages.flatMap((pkg) => scanTarball(pkg, rules));
    if (problems.length > 0) {
      console.error(`pack: ${problems.length} problem(s), nothing was copied:`);
      for (const text of problems) console.error(`- ${text}`);
      return 1;
    }
    mkdirSync(target, { recursive: true });
    for (const pkg of packages) {
      const tarball = pkg.tarball as string;
      copyFileSync(tarball, path.join(target, path.basename(tarball)));
      console.log(`pack: ${pkg.name}@${pkg.manifest?.version} -> ${path.basename(tarball)}`);
    }
    console.log(`pack: ${packages.length} tarballs of ${lockstep.version} in ${target}`);
    return 0;
  } catch (error) {
    if (!(error instanceof CheckFailure)) throw error;
    console.error(`pack: ${error.message}`);
    return 1;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2));
}
