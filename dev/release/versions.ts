/**
 * Launchway's one version (decision 0007): every package in packages/ carries it, and so does
 * `packages/nx/generators.json`. Used by `pnpm packages:version` (version.ts) and by the publish
 * workflow (publish.ts), so this file imports only Node's own modules: the publish job runs it
 * without installing anything.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/** A version as semver 2.0 defines it, without build metadata (npm ignores it). */
export interface Version {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  /** Prerelease identifiers; numeric ones as numbers. Empty for a release. */
  readonly prerelease: readonly (string | number)[];
}

const NUMBER = "0|[1-9]\\d*";
const IDENTIFIER = `(?:${NUMBER}|\\d*[a-zA-Z-][0-9a-zA-Z-]*)`;
const SEMVER = new RegExp(
  `^(${NUMBER})\\.(${NUMBER})\\.(${NUMBER})(?:-(${IDENTIFIER}(?:\\.${IDENTIFIER})*))?$`,
);

/** The version, or undefined when `text` is not an exact semver version such as 1.2.3 or 1.2.3-rc.1. */
export function parseVersion(text: string): Version | undefined {
  const match = SEMVER.exec(text);
  if (match === null) return undefined;
  const [major, minor, patch] = [match[1], match[2], match[3]].map(Number) as [
    number,
    number,
    number,
  ];
  if (![major, minor, patch].every(Number.isSafeInteger)) return undefined;
  const prerelease = (match[4]?.split(".") ?? []).map((part) =>
    /^\d+$/.test(part) ? Number(part) : part,
  );
  return { major, minor, patch, prerelease };
}

/** Semver precedence: negative if a < b, 0 if equal, positive if a > b. */
export function compareVersions(a: Version, b: Version): number {
  for (const key of ["major", "minor", "patch"] as const) {
    if (a[key] !== b[key]) return a[key] - b[key];
  }
  // A release ranks above its prereleases.
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    return b.prerelease.length - a.prerelease.length;
  }
  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < length; i++) {
    const x = a.prerelease[i];
    const y = b.prerelease[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    if (typeof x === "number" && typeof y === "number") return x - y;
    // Numeric identifiers rank below alphanumeric ones.
    if (typeof x === "number") return -1;
    if (typeof y === "number") return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

const ZERO: Version = { major: 0, minor: 0, patch: 0, prerelease: [] };

/**
 * Why `next` cannot be Launchway's next version, or undefined when it can. It must be an exact
 * semver version above 0.0.0 (`nx migrate` reads anything else as 0.0.0, so `launchway update`
 * would not see it; decision 0007) and above `current`, the version the packages have now.
 */
export function refuseVersion(next: string, current: string): string | undefined {
  const version = parseVersion(next);
  if (version === undefined) {
    return `"${next}" is not an exact semver version such as 1.2.3 or 1.2.3-rc.1 (no leading "v", no range, no build metadata).`;
  }
  if (compareVersions(version, ZERO) <= 0) {
    return `${next} is not above 0.0.0: nx migrate reads such a version as 0.0.0, so \`launchway update\` would not see it (decision 0007). Use 0.0.1 or above.`;
  }
  const now = parseVersion(current);
  if (now !== undefined && compareVersions(version, now) <= 0) {
    return `${next} is not above the packages' current version, ${current}: a published version can never be published again, and \`launchway update\` only moves forward.`;
  }
  return undefined;
}

/** The dist-tag a version is published under: `latest` for a release, `next` for a prerelease. */
export function distTag(version: string): "latest" | "next" {
  return (parseVersion(version)?.prerelease.length ?? 0) > 0 ? "next" : "latest";
}

export interface PackageVersion {
  /** The folder in packages/, such as `cdk-patterns`. */
  readonly folder: string;
  readonly name: string;
  readonly version: string;
}

/** Every package in `root`/packages, sorted by name. */
export function readPackages(root: string): PackageVersion[] {
  const dir = path.join(root, "packages");
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .filter((entry) => existsSync(path.join(dir, entry.name, "package.json")))
    .map((entry) => {
      const manifest = JSON.parse(
        readFileSync(path.join(dir, entry.name, "package.json"), "utf8"),
      ) as { name: string; version: string };
      return { folder: entry.name, name: manifest.name, version: manifest.version };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The other files that carry Launchway's version: `version` in each, relative to the root. */
export const OTHER_VERSION_FILES: readonly string[] = ["packages/nx/generators.json"];

/**
 * The one version every package and every other version file has, or the list of what differs
 * (lockstep versions, decision 0007).
 */
export function lockstepVersion(
  root: string,
): { readonly version: string } | { readonly problems: readonly string[] } {
  const found = [
    ...readPackages(root).map((pkg) => ({
      where: `packages/${pkg.folder}/package.json (${pkg.name})`,
      version: pkg.version,
    })),
    ...OTHER_VERSION_FILES.map((file) => ({
      where: file,
      version: (JSON.parse(readFileSync(path.join(root, file), "utf8")) as { version?: string })
        .version,
    })),
  ];
  const versions = new Set(found.map((entry) => entry.version));
  const [first] = found;
  if (versions.size === 1 && first?.version !== undefined) return { version: first.version };
  return {
    problems: found.map((entry) => `${entry.where}: ${entry.version ?? "no version"}`),
  };
}
