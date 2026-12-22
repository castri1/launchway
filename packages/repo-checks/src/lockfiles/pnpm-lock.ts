/**
 * pnpm-lock.yaml: where every npm package comes from. pnpm 12 writes the lockfile as two YAML
 * documents (pnpm itself, `packageManagerDependencies`, then the workspace), so every document is
 * read.
 */
import path from "node:path";
import { parseAllDocuments } from "yaml";

/** The only registry packages may come from. */
export const NPM_REGISTRY = "https://registry.npmjs.org/";
/** Names of Launchway's own published packages. */
export function isLaunchwayPackageName(name: string): boolean {
  return name.startsWith("@launchway/") || name === "create-launchway";
}

/** One `packages:` entry: its key (`name@version`), name and resolution. */
export interface LockedPackage {
  readonly key: string;
  readonly name: string;
  readonly resolution: unknown;
}

/** An importer's dependency on a version that starts with `link:`. */
export interface LockedLink {
  readonly importer: string;
  readonly dependency: string;
  readonly target: string;
}

export interface PnpmLock {
  readonly packages: LockedPackage[];
  /** Importer folders, repository-relative ("." for the root). */
  readonly importers: string[];
  readonly links: LockedLink[];
}

/** The name of a `packages:` key: `name@version`, scoped names included. */
export function packageName(key: string): string {
  const at = key.indexOf("@", 1);
  return at === -1 ? key : key.slice(0, at);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reads the packages, importers and `link:` dependencies of every document. */
export function parsePnpmLock(text: string): PnpmLock {
  const packages: LockedPackage[] = [];
  const importers: string[] = [];
  const links: LockedLink[] = [];
  for (const document of parseAllDocuments(text)) {
    const error = document.errors[0];
    if (error !== undefined) throw new Error(`not valid YAML: ${error.message}`);
    const data: unknown = document.toJS();
    if (!isRecord(data)) continue;
    if (data.packages !== undefined && data.packages !== null && !isRecord(data.packages)) {
      throw new Error("its packages section is not a map");
    }
    if (data.importers !== undefined && data.importers !== null && !isRecord(data.importers)) {
      throw new Error("its importers section is not a map");
    }
    if (isRecord(data.packages)) {
      for (const [key, entry] of Object.entries(data.packages)) {
        const resolution = isRecord(entry) ? entry.resolution : undefined;
        packages.push({ key, name: packageName(key), resolution });
      }
    }
    if (isRecord(data.importers)) {
      for (const [importer, sections] of Object.entries(data.importers)) {
        if (!importers.includes(importer)) importers.push(importer);
        if (!isRecord(sections)) continue;
        for (const section of Object.values(sections)) {
          if (!isRecord(section)) continue;
          for (const [dependency, locked] of Object.entries(section)) {
            const version = isRecord(locked) ? locked.version : undefined;
            if (typeof version === "string" && version.startsWith("link:")) {
              links.push({ importer, dependency, target: version.slice("link:".length) });
            }
          }
        }
      }
    }
  }
  return { packages, importers, links };
}

/**
 * Local tarballs that are accepted for Launchway's own packages, and only those: `dev/try-preset.ts`
 * installs the packages it has just packed, because they aren't published yet.
 */
export interface LocalTarballs {
  /** Absolute folder the tarballs must be in. */
  readonly folder: string;
  /** The repository root, which `file:` paths in the lockfile are relative to. */
  readonly root: string;
}

function isInside(file: string, folder: string): boolean {
  const relative = path.relative(folder, file);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/** A version the npm registry serves: semver, without a registry prefix or another source. */
const REGISTRY_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
/** A Subresource Integrity hash, as pnpm writes it. */
const INTEGRITY = /^sha(?:1|256|384|512)-[A-Za-z0-9+/]+={0,2}$/;

/** True for a tarball URL on the npm registry itself: https, its host, no port or credentials. */
export function isNpmRegistryUrl(url: string): boolean {
  if (!url.startsWith(NPM_REGISTRY)) return false;
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === "https:" &&
      parsed.hostname === "registry.npmjs.org" &&
      parsed.port === "" &&
      parsed.username === "" &&
      parsed.password === ""
    );
  } catch {
    return false;
  }
}

/**
 * Why a package is not the npm registry's, or undefined if it is. Only one shape passes:
 * `resolution: {integrity}` (or with a `tarball` on the npm registry) under a `name@<semver>` key.
 * An entry without a tarball is downloaded from whichever registry pnpm is configured with, which
 * `checkRegistrySettings()` checks.
 */
function nonRegistrySource(
  pkg: LockedPackage,
  localTarballs: LocalTarballs | undefined,
): string | undefined {
  const resolution = pkg.resolution;
  if (!isRecord(resolution)) return "has no resolution";
  if (resolution.type === "git" || "repo" in resolution || "commit" in resolution) {
    const repo = typeof resolution.repo === "string" ? resolution.repo : "?";
    const commit = typeof resolution.commit === "string" ? `#${resolution.commit}` : "";
    return `comes from a git repository (${repo}${commit})`;
  }
  if (resolution.type === "directory" || "directory" in resolution) {
    return `comes from a local folder (${String(resolution.directory)})`;
  }
  if (resolution.type !== undefined) {
    return `has a "${String(resolution.type)}" resolution`;
  }
  const unknown = Object.keys(resolution).filter((key) => key !== "integrity" && key !== "tarball");
  if (unknown.length > 0) return `has a resolution with ${unknown.join(", ")}`;
  const version = pkg.key.slice(pkg.name.length + 1);
  const tarball = resolution.tarball;
  let local = false;
  if (tarball !== undefined) {
    if (typeof tarball !== "string") return "has a tarball that is not a URL";
    // The key already names a tarball that isn't the registry's: don't repeat it.
    const named = version === tarball;
    if (tarball.startsWith("file:")) {
      const file = path.resolve(localTarballs?.root ?? "/", tarball.slice("file:".length));
      if (
        localTarballs === undefined ||
        !isLaunchwayPackageName(pkg.name) ||
        !isInside(file, localTarballs.folder)
      ) {
        return named ? "comes from a local file" : `comes from a local file (${tarball})`;
      }
      local = true;
    } else if (!isNpmRegistryUrl(tarball)) {
      return named ? "is downloaded from that URL" : `is downloaded from ${tarball}`;
    }
  }
  if (typeof resolution.integrity !== "string" || resolution.integrity === "") {
    return "has no integrity hash";
  }
  if (!INTEGRITY.test(resolution.integrity)) return "has an integrity hash this check can't read";
  if (!local && !REGISTRY_VERSION.test(version) && version !== tarball) {
    return `is locked at "${version}", which is not a version of the npm registry (a named registry's prefix or another source)`;
  }
  return undefined;
}

/** One problem per package that doesn't come from the npm registry, and per stray `link:`. */
export function checkPnpmLock(
  lock: PnpmLock,
  file = "pnpm-lock.yaml",
  localTarballs?: LocalTarballs,
): string[] {
  const problems: string[] = [];
  for (const pkg of lock.packages) {
    const source = nonRegistrySource(pkg, localTarballs);
    if (source !== undefined) {
      problems.push(
        `${file}: ${pkg.key} ${source}. npm packages must come from the npm registry (${NPM_REGISTRY}) with an integrity hash: depend on the registry's version instead.`,
      );
    }
  }
  const importers = new Set(lock.importers.map((importer) => path.posix.normalize(importer)));
  for (const link of lock.links) {
    const target = path.posix.normalize(path.posix.join(link.importer, link.target));
    if (!importers.has(target)) {
      problems.push(
        `${file}: ${link.importer === "." ? "the root package" : link.importer} links ${link.dependency} to ${link.target}, which is not a package of this workspace. Depend on a workspace package ("workspace:*") or on the npm registry's version instead.`,
      );
    }
  }
  return problems;
}
