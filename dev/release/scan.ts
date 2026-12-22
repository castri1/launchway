/**
 * Scans the tarballs a release publishes for private values (dev/private-values.ts, scanTarball),
 * plus LAUNCHWAY_PRIVATE_VALUES when it is set: only regular UTF-8 files and folders under
 * package/, and none of the values, nor an unknown account ID, a real email address or a stray
 * GitHub owner, in any path or file. Messages name a value by its position, never by its text.
 *
 *   LAUNCHWAY_PRIVATE_VALUES=<values> node dev/release/scan.ts --tarballs <dir>
 *
 * publish.yml runs it in its scan job, between verify and publish, without an exact list: the
 * tarballs are built only from this public repository, so a value of a private deployment can
 * only reach them after it was committed here, where checks.yml's general rules would already
 * have caught it. The job installs and builds nothing; this file, dev/private-values.ts and
 * dev/tarball.ts use only Node.js built-ins. It exits 1 if <dir> holds no tarball or anything
 * but tarballs, or if any tarball fails.
 */
import { readdirSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  CheckFailure,
  launchwayRepository,
  PRIVATE_VALUES_VARIABLE,
  scanRules,
  scanTarball,
} from "../private-values.ts";
import { readTarball } from "../tarball.ts";

const NAME = "scan";

/** The package a tarball holds, from its own package/package.json, and its folder in packages/. */
function packageOf(tarball: string): { name: string; folder: string } {
  const manifest = readTarball(tarball).find((entry) => entry.name === "package/package.json");
  if (manifest?.content === undefined) {
    throw new CheckFailure(`${path.basename(tarball)} has no package/package.json.`);
  }
  const name = (JSON.parse(manifest.content.toString("utf8")) as { name?: unknown }).name;
  const match = typeof name === "string" ? /^(?:@launchway\/)?([a-z0-9-]+)$/.exec(name) : null;
  if (typeof name !== "string" || match === null) {
    throw new CheckFailure(`${path.basename(tarball)} is not a Launchway package.`);
  }
  return { name, folder: match[1] as string };
}

export function main(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): number {
  const { values } = parseArgs({
    args: [...argv],
    options: { tarballs: { type: "string" } },
  });
  if (values.tarballs === undefined) {
    console.error(
      `Usage: [${PRIVATE_VALUES_VARIABLE}=<values>] node dev/release/scan.ts --tarballs <dir>`,
    );
    return 2;
  }
  try {
    const rules = scanRules(launchwayRepository(), false, env, (text) =>
      console.log(`${NAME}: ${text}`),
    );
    const dir = path.resolve(values.tarballs);
    const files = readdirSync(dir).sort();
    const others = files.filter((file) => !file.endsWith(".tgz"));
    if (files.length === others.length || others.length > 0) {
      throw new CheckFailure(
        `${dir} must hold the release's tarballs (*.tgz) and nothing else; it holds ${files.length === 0 ? "nothing" : files.join(", ")}.`,
      );
    }
    const problems: string[] = [];
    for (const file of files) {
      const tarball = path.join(dir, file);
      let pkg: { name: string; folder: string };
      try {
        pkg = packageOf(tarball);
      } catch (error) {
        problems.push(`${file}: ${(error as Error).message}`);
        continue;
      }
      problems.push(...scanTarball({ ...pkg, tarball }, rules));
    }
    if (problems.length > 0) {
      console.error(`${NAME}: ${problems.length} problem(s); nothing may be published:`);
      for (const text of problems) console.error(`- ${text}`);
      return 1;
    }
    console.log(`${NAME}: ${files.length} tarballs hold no private value.`);
    return 0;
  } catch (error) {
    if (!(error instanceof CheckFailure)) throw error;
    console.error(`${NAME}: ${error.message}`);
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2));
}
