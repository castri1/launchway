/**
 * Publishes Launchway's packed packages (decision 0009). Used by .github/workflows/publish.yml and,
 * against a local Verdaccio, by `pnpm e2e` (dev/e2e/publish.ts), so the release path is tested on
 * every e2e run.
 *
 *   node dev/release/publish.ts check-tag <tag>
 *     The tag must be `v<version>`, with the version every package has (lockstep, decision 0007),
 *     above 0.0.0.
 *
 *   node dev/release/publish.ts publish --tarballs <dir> --registry <url> [--provenance]
 *     Publishes every tarball in <dir> (made by dev/release/pack.ts) with `pnpm publish <tarball>`,
 *     dependencies first. The tarballs must be exactly the packages in packages/, all at the
 *     version the packages have. A version already in the registry is skipped if the registry's
 *     `dist.integrity` for it is the tarball's sha512, so a run that failed half-way can simply be
 *     run again; if it differs, nothing is published. Only two registries are accepted: one on this
 *     machine (127.0.0.1, without provenance), or npmjs from publish.yml in GitHub Actions for a
 *     `v*` tag, with provenance.
 *
 * Only Node's own modules are imported: the publish job runs this without installing anything,
 * so no dependency's code runs where the job can get an npm publishing token.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { distTag, lockstepVersion, readPackages, refuseVersion } from "./versions.ts";

const ROOT = path.resolve(import.meta.dirname, "..", "..");
export const NPMJS = "https://registry.npmjs.org/";
export const WORKFLOW_FILE = ".github/workflows/publish.yml";

export class PublishError extends Error {}

/** A packed package: the tarball and what its package.json says. */
export interface Tarball {
  readonly file: string;
  readonly name: string;
  readonly version: string;
  /**
   * The other packages of the set it needs: its dependencies, peer and optional dependencies, and
   * those it installs at runtime (`INSTALLS_AT_RUNTIME`).
   */
  readonly needs: readonly string[];
}

export interface PackedManifest {
  name?: string;
  version?: string;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

/**
 * Packages that install others by version at runtime, without declaring them: create-launchway
 * runs `pnpm add @launchway/nx@<its version>`, and @launchway/nx's preset pins every
 * `@launchway/*` package at its own version in the new repository's catalog. They are published
 * after those, so `npx create-launchway` never finds its version missing.
 */
const INSTALLS_AT_RUNTIME: Readonly<Record<string, (names: readonly string[]) => string[]>> = {
  "@launchway/nx": (names) => names.filter((name) => name.startsWith("@launchway/")),
  "create-launchway": (names) => [...names],
};

/** The package.json inside a tarball made by `pnpm pack` (always under `package/`). */
export function readManifest(file: string): PackedManifest {
  const result = spawnSync("tar", ["-xzOf", file, "package/package.json"], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new PublishError(
      `Cannot read package/package.json in ${file}: ${result.stderr || result.error?.message}`,
    );
  }
  return JSON.parse(result.stdout) as PackedManifest;
}

/** Reads every `.tgz` in `dir`, sorted by file name. */
export function readTarballs(
  dir: string,
  read: (file: string) => PackedManifest = readManifest,
): Tarball[] {
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".tgz"))
    .sort()
    .map((name) => path.join(dir, name));
  const manifests = files.map((file) => ({ file, manifest: read(file) }));
  const names = new Set(
    manifests.flatMap(({ manifest }) => (manifest.name === undefined ? [] : [manifest.name])),
  );
  return manifests.map(({ file, manifest }) => {
    if (manifest.name === undefined || manifest.version === undefined) {
      throw new PublishError(`${file}: its package.json has no name or version.`);
    }
    const declared = [
      manifest.dependencies,
      manifest.peerDependencies,
      manifest.optionalDependencies,
    ].flatMap((field) => Object.keys(field ?? {}));
    const needs = [
      ...new Set([...declared, ...(INSTALLS_AT_RUNTIME[manifest.name]?.([...names]) ?? [])]),
    ]
      .filter((dependency) => names.has(dependency) && dependency !== manifest.name)
      .sort();
    return { file, name: manifest.name, version: manifest.version, needs };
  });
}

/**
 * The tarballs in publishing order: every package after the packages it depends on, ties by
 * name. So at every moment of a run, each published version's dependencies are published too.
 */
export function publishOrder(tarballs: readonly Tarball[]): Tarball[] {
  const left = new Map(tarballs.map((tarball) => [tarball.name, tarball]));
  if (left.size !== tarballs.length) {
    throw new PublishError("Two tarballs have the same package name.");
  }
  const ordered: Tarball[] = [];
  while (left.size > 0) {
    const ready = [...left.values()]
      .filter((tarball) => tarball.needs.every((name) => !left.has(name)))
      .sort((a, b) => a.name.localeCompare(b.name));
    const next = ready[0];
    if (next === undefined) {
      throw new PublishError(
        `The packages depend on each other in a cycle, so there is no order to publish them in: ${[...left.keys()].join(", ")}.`,
      );
    }
    ordered.push(next);
    left.delete(next.name);
  }
  return ordered;
}

/**
 * Why the tarballs are not exactly one per expected package, all at `version`; undefined when
 * they are.
 */
export function refuseTarballs(
  tarballs: readonly Tarball[],
  expectedNames: readonly string[],
  version: string,
): string | undefined {
  const names = tarballs.map((tarball) => tarball.name);
  const missing = expectedNames.filter((name) => !names.includes(name));
  const unexpected = names.filter((name) => !expectedNames.includes(name));
  const wrongVersion = tarballs.filter((tarball) => tarball.version !== version);
  const problems = [
    ...(missing.length > 0 ? [`no tarball for ${missing.join(", ")}`] : []),
    ...(unexpected.length > 0
      ? [`tarballs of packages not in packages/: ${unexpected.join(", ")}`]
      : []),
    ...wrongVersion.map((tarball) => `${tarball.name} is ${tarball.version}, not ${version}`),
  ];
  return problems.length > 0 ? `${problems.join("; ")}.` : undefined;
}

export function isLocalRegistry(url: string): boolean {
  const { protocol, hostname } = new URL(url);
  return protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(hostname);
}

/**
 * Why publishing to `registry` is refused here, or undefined. A registry on this machine is
 * always allowed (without provenance, which needs CI). npmjs is allowed only from publish.yml,
 * started by pushing a `v*` tag, in GitHub Actions, with provenance: a person or an agent who
 * runs this on a laptop logged in to npm cannot publish by mistake.
 */
export function refuseRegistry(
  registry: string,
  provenance: boolean,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  if (isLocalRegistry(registry)) {
    return provenance
      ? "Provenance needs GitHub Actions' OIDC token, so it is only for the npmjs publish in publish.yml. Leave out --provenance for a local registry."
      : undefined;
  }
  if (registry !== NPMJS) {
    return `${registry} is neither a registry on this machine nor ${NPMJS}.`;
  }
  const expectedWorkflow = `${env.GITHUB_REPOSITORY}/${WORKFLOW_FILE}@${env.GITHUB_REF}`;
  if (
    env.GITHUB_ACTIONS !== "true" ||
    env.GITHUB_EVENT_NAME !== "push" ||
    env.GITHUB_REF?.startsWith("refs/tags/v") !== true ||
    env.GITHUB_WORKFLOW_REF !== expectedWorkflow
  ) {
    return `Launchway is published to npm only by ${WORKFLOW_FILE}, started by pushing a v<version> tag on main, after a person approves the \`npm\` environment (dev/release/README.md). Use a local registry (127.0.0.1) to try the publish.`;
  }
  if (!provenance) {
    return "Publishing to npm needs --provenance: every Launchway version links to the commit and workflow that built it.";
  }
  return undefined;
}

/** A file's Subresource Integrity sha512, as npm records it in a version's `dist.integrity`. */
export function tarballIntegrity(file: string): string {
  return `sha512-${createHash("sha512").update(readFileSync(file)).digest("base64")}`;
}

/**
 * The registry's `dist.integrity` for `name@version`, or undefined if that version is not in the
 * registry. Fails on anything but a clear answer, and when a published version has no sha512.
 */
export async function publishedIntegrity(
  registry: string,
  name: string,
  version: string,
): Promise<string | undefined> {
  const url = new URL(name.replace("/", "%2f"), registry);
  const response = await fetch(url, {
    headers: { accept: "application/vnd.npm.install-v1+json" },
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status === 404) return undefined;
  if (!response.ok) {
    throw new PublishError(
      `${url} answered HTTP ${response.status}, so it is unknown whether ${name}@${version} is published. Run again.`,
    );
  }
  const packument = (await response.json()) as {
    versions?: Record<string, { dist?: { integrity?: unknown } } | undefined>;
  };
  const published = packument.versions?.[version];
  if (published === undefined) return undefined;
  const integrity = published.dist?.integrity;
  if (typeof integrity !== "string" || !integrity.startsWith("sha512-")) {
    throw new PublishError(
      `${url} lists ${name}@${version} without a sha512 dist.integrity, so it is unknown whether it is the tarball here.`,
    );
  }
  return integrity;
}

/** Runs a command; returns its exit code and output. */
export type Runner = (
  command: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
) => Promise<{ readonly code: number | null; readonly output: string }>;

/** Runs a command with its output shown as it comes, and kept for the error message. */
export const streamingRunner: Runner = (command, args, { cwd, env }) =>
  new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
      process.stdout.write(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
      process.stderr.write(chunk);
    });
    child.on("error", (error) => resolve({ code: null, output: `${output}${error.message}` }));
    child.on("close", (code) => resolve({ code, output }));
  });

export interface PublishOptions {
  /** The folder holding the tarballs, and nothing else ending in .tgz. */
  readonly tarballs: string;
  /** The package names that must be published: those in packages/. */
  readonly expectedNames: readonly string[];
  readonly version: string;
  readonly registry: string;
  /** The dist-tag; by default `latest` for a release and `next` for a prerelease. */
  readonly tag?: string;
  readonly provenance: boolean;
  /** The environment of `pnpm publish` (and of the registry check). */
  readonly env: NodeJS.ProcessEnv;
  readonly run?: Runner;
  readonly log?: (text: string) => void;
  /** For tests: a version's `dist.integrity` in the registry, undefined if not published. */
  readonly publishedIntegrity?: (name: string, version: string) => Promise<string | undefined>;
  /** For tests: reads a tarball's package.json. */
  readonly read?: (file: string) => PackedManifest;
}

export interface PublishResult {
  readonly published: readonly string[];
  /** Already in the registry, with the same integrity as the tarball: skipped. */
  readonly skipped: readonly string[];
}

/** Publishes the tarballs in dependency order with `pnpm publish <tarball>`; see the file comment. */
export async function publishTarballs(options: PublishOptions): Promise<PublishResult> {
  const log = options.log ?? ((text: string) => console.log(text));
  const run = options.run ?? streamingRunner;
  const refusedRegistry = refuseRegistry(options.registry, options.provenance, options.env);
  if (refusedRegistry !== undefined) throw new PublishError(refusedRegistry);
  if (
    !isLocalRegistry(options.registry) &&
    options.env.GITHUB_REF !== `refs/tags/v${options.version}`
  ) {
    throw new PublishError(
      `This run is for ${options.env.GITHUB_REF}, but the packages are at ${options.version}: only the tag v${options.version} publishes them.`,
    );
  }

  const tarballs = readTarballs(options.tarballs, options.read);
  const refused = refuseTarballs(tarballs, options.expectedNames, options.version);
  if (refused !== undefined) {
    throw new PublishError(`The tarballs in ${options.tarballs} are not the release: ${refused}`);
  }
  const tag = options.tag ?? distTag(options.version);
  const inRegistry =
    options.publishedIntegrity ??
    ((name, version) => publishedIntegrity(options.registry, name, version));

  // Every version already in the registry must be exactly its tarball, checked before anything
  // is published: a published version never changes, so a different one means these tarballs
  // are not that release.
  const ordered = publishOrder(tarballs);
  const already = new Set<Tarball>();
  const differ: string[] = [];
  for (const tarball of ordered) {
    const registered = await inRegistry(tarball.name, tarball.version);
    if (registered === undefined) continue;
    const local = tarballIntegrity(tarball.file);
    if (registered === local) already.add(tarball);
    else {
      differ.push(
        `${tarball.name}@${tarball.version}: the registry has ${registered}, ${path.basename(tarball.file)} is ${local}`,
      );
    }
  }
  if (differ.length > 0) {
    throw new PublishError(
      `${differ.length === 1 ? "A version" : "Versions"} already in ${options.registry} ${differ.length === 1 ? "is" : "are"} not the tarball${differ.length === 1 ? "" : "s"} here, so nothing was published:\n${differ.map((line) => `  ${line}`).join("\n")}\nA published version never changes. If the code changed since it was published, release it as a new version (\`pnpm packages:version <version>\` in a pull request, then its tag).`,
    );
  }

  const done: string[] = [];
  const skipped: string[] = [];
  for (const tarball of ordered) {
    const spec = `${tarball.name}@${tarball.version}`;
    if (already.has(tarball)) {
      log(`${spec} is already in ${options.registry}, the same tarball: skipped.`);
      skipped.push(spec);
      continue;
    }
    log(`Publishing ${spec} (tag ${tag}${options.provenance ? ", with provenance" : ""})`);
    const args = [
      "publish",
      tarball.file,
      "--registry",
      options.registry,
      "--access",
      "public",
      "--tag",
      tag,
      // The checks (clean tree, branch) were made before packing; the tarball is what is published.
      "--no-git-checks",
      "--ignore-scripts",
      ...(options.provenance ? ["--provenance"] : []),
    ];
    const result = await run("pnpm", args, {
      cwd: path.dirname(tarball.file),
      env: options.env,
    });
    if (result.code !== 0) {
      throw new PublishError(
        `\`pnpm ${args.join(" ")}\` failed (exit ${result.code ?? "error"}). Published so far: ${done.join(", ") || "none"}; skipped: ${skipped.join(", ") || "none"}. Publishing is safe to run again: versions already published are skipped.\n${result.output.trim().split("\n").slice(-30).join("\n")}`,
      );
    }
    done.push(spec);
  }
  return { published: done, skipped };
}

/** check-tag: why `tag` cannot be published from `root`, or undefined. */
export function refuseTag(root: string, tag: string): string | undefined {
  const lockstep = lockstepVersion(root);
  if ("problems" in lockstep) {
    return `The packages do not share one version (decision 0007):\n${lockstep.problems.map((line) => `  ${line}`).join("\n")}`;
  }
  if (tag !== `v${lockstep.version}`) {
    return `The tag ${tag} does not match the packages' version, ${lockstep.version}: the tag must be v${lockstep.version}. Set the version with \`pnpm packages:version <version>\` in a pull request, merge it, then tag the merge commit.`;
  }
  return refuseVersion(lockstep.version, "0.0.0");
}

function appendSummary(lines: readonly string[]): void {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (file !== undefined && file !== "") appendFileSync(file, `${lines.join("\n")}\n`);
}

async function main(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === "check-tag" && rest.length === 1) {
    const tag = rest[0] as string;
    const refused = refuseTag(ROOT, tag);
    if (refused !== undefined) {
      console.error(`check-tag: ${refused}`);
      return 1;
    }
    console.log(`check-tag: ${tag} matches the version of every package.`);
    return 0;
  }
  if (command === "publish") {
    const { values } = parseArgs({
      args: [...rest],
      options: {
        tarballs: { type: "string" },
        registry: { type: "string" },
        provenance: { type: "boolean", default: false },
      },
      strict: true,
    });
    if (values.tarballs === undefined || values.registry === undefined) {
      console.error("publish: --tarballs <dir> and --registry <url> are required.");
      return 2;
    }
    const lockstep = lockstepVersion(ROOT);
    if ("problems" in lockstep) {
      console.error(
        `publish: the packages do not share one version:\n${lockstep.problems.join("\n")}`,
      );
      return 1;
    }
    const registry = values.registry.endsWith("/") ? values.registry : `${values.registry}/`;
    const result = await publishTarballs({
      tarballs: path.resolve(values.tarballs),
      expectedNames: readPackages(ROOT).map((pkg) => pkg.name),
      version: lockstep.version,
      registry,
      provenance: values.provenance,
      env: process.env,
    });
    const lines = [
      `### Launchway ${lockstep.version}`,
      "",
      ...result.published.map((spec) => `- published \`${spec}\``),
      ...result.skipped.map((spec) => `- already published, skipped: \`${spec}\``),
    ];
    console.log(lines.join("\n"));
    appendSummary(lines);
    return 0;
  }
  console.error(
    "Usage: node dev/release/publish.ts check-tag <tag>\n       node dev/release/publish.ts publish --tarballs <dir> --registry <url> [--provenance]",
  );
  return 2;
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    if (!(error instanceof PublishError)) throw error;
    console.error(`publish: ${error.message}`);
    process.exitCode = 1;
  }
}
