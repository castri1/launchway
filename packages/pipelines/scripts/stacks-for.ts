/**
 * Prints the stacks of a cloud assembly that belong to one environment, one per line, for a
 * pipeline's deploy action:
 *
 *   node stacks-for.ts <cdk.out folder> <account> <region>
 *
 * A stack belongs to the environment when its `environment` in `manifest.json` is exactly
 * `aws://<account>/<region>`. The app sets `env` on every stack from platform/config, and every
 * environment is its own account, so this is the precise selection. It fails when no stack
 * matches or when a stack has no concrete environment, so a deploy never runs on a guess.
 *
 * This file is copied into the build output and run there with plain `node`: it imports only
 * Node's own modules.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

interface Manifest {
  readonly artifacts?: Record<string, { readonly type?: string; readonly environment?: string }>;
}

/** The IDs of the assembly's stacks for `aws://<account>/<region>`, in manifest order. */
export function stacksForEnvironment(
  manifestJson: string,
  account: string,
  region: string,
): string[] {
  const manifest = JSON.parse(manifestJson) as Manifest;
  const expected = `aws://${account}/${region}`;
  const stacks = Object.entries(manifest.artifacts ?? {}).filter(
    ([, artifact]) => artifact.type === "aws:cloudformation:stack",
  );
  const unresolved = stacks.filter(
    ([, artifact]) => !/^aws:\/\/\d{12}\/[a-z0-9-]+$/.test(artifact.environment ?? ""),
  );
  if (unresolved.length > 0) {
    throw new Error(
      `stacks without a concrete account and region: ${unresolved
        .map(([id, artifact]) => `${id} (${artifact.environment ?? "none"})`)
        .join(", ")}. Every stack needs env set from platform/config.`,
    );
  }
  const selected = stacks
    .filter(([, artifact]) => artifact.environment === expected)
    .map(([id]) => id);
  if (selected.length === 0) {
    throw new Error(
      `the cloud assembly has no stack for ${expected}; it has ${stacks
        .map(([id, artifact]) => `${id} (${artifact.environment})`)
        .join(", ")}.`,
    );
  }
  return selected;
}

if (import.meta.main) {
  const [assembly, account, region] = process.argv.slice(2);
  if (assembly === undefined || account === undefined || region === undefined) {
    console.error("usage: node stacks-for.ts <cdk.out folder> <account> <region>");
    process.exitCode = 2;
  } else {
    try {
      const manifest = readFileSync(path.join(assembly, "manifest.json"), "utf8");
      for (const id of stacksForEnvironment(manifest, account, region)) console.log(id);
    } catch (error) {
      console.error(`stacks-for: ${(error as Error).message}`);
      process.exitCode = 1;
    }
  }
}
