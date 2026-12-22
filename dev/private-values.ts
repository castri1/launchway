/**
 * Values that must never reach a published package, and how `pnpm check:packages` finds them in
 * every file of every tarball. Launchway's repository has no deployment of its own, so it knows no
 * real account ID or email address to look for: it fails on anything that looks like one and is
 * not a placeholder, and on an optional exact list a maintainer or CI supplies.
 *
 * 1. Any 12-digit number (an AWS account ID) that isn't one of PLACEHOLDER_ACCOUNTS.
 * 2. Any email address outside the domains reserved for examples and tests (EXAMPLE_EMAIL_DOMAIN).
 * 3. Every value of the environment variable LAUNCHWAY_PRIVATE_VALUES (newline- or comma-separated,
 *    matched case-insensitively after Unicode NFC normalization of both sides): for example the
 *    account IDs and email domain of a deployment that uses Launchway, kept in a CI secret.
 *    Messages name a value by its position, never by its text, so a secret never reaches a log.
 *    Whoever reads the variable deletes it from process.env, and childEnv() keeps it out of
 *    every command the checks run.
 * 4. The owner of Launchway's GitHub repository (`repository` in the root package.json), anywhere
 *    but the `repository`, `homepage` and `bugs` fields of a package's package.json, and there
 *    only while they are exactly the values check-packages.ts expects (sourceFields()).
 *
 * File contents must be UTF-8 text without NUL bytes (else the file fails, unless BINARY_FILES
 * lists it): what can't be decoded can't be checked.
 *
 * Messages give the file and line, not the value found: a real account ID or address is a trace of
 * a deployment, and the check's output may be a public CI log.
 *
 * packages/nx/src/preset/generator.test.ts keeps its own copy of rules 1 and 2 (a package's tests
 * import only from their package and other packages); private-values.test.ts checks that the two
 * copies are the same.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readTarball, type TarEntry } from "./tarball.ts";

const ROOT = path.resolve(import.meta.dirname, "..");

/** A check failed in a way that stops it: the message says how to fix it. */
export class CheckFailure extends Error {}

/**
 * Launchway's GitHub repository, `<owner>/<repo>`, from `repository.url` in the root package.json
 * (`git+https://github.com/<owner>/<repo>.git`). Every package's `repository`, `homepage` and
 * `bugs` point at it; npm checks `repository.url` against the repository a version was built in
 * when it records provenance (decision 0009). It is not this deployment's repository
 * (its own config), which may be another one.
 */
export function launchwayRepository(root: string = ROOT): string {
  const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
    repository?: { type?: unknown; url?: unknown } | string;
  };
  const repository = manifest.repository;
  const url = typeof repository === "object" ? repository.url : undefined;
  const match =
    typeof repository === "object" && repository.type === "git" && typeof url === "string"
      ? /^git\+https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+?)\.git$/.exec(url)
      : null;
  if (match === null) {
    throw new CheckFailure(
      `${path.join(root, "package.json")}: "repository" is ${JSON.stringify(repository)}. Fix: set it to Launchway's GitHub repository, { "type": "git", "url": "git+https://github.com/<owner>/<repo>.git" }, the repository every package names and is published from.`,
    );
  }
  return match[1] as string;
}

/** The source fields of a package's package.json, for the package in packages/<folder>. */
export function sourceFields(
  folder: string,
  repository: string,
): {
  repository: { type: string; url: string; directory: string };
  homepage: string;
  bugs: { url: string };
} {
  const url = `https://github.com/${repository}`;
  return {
    repository: { type: "git", url: `git+${url}.git`, directory: `packages/${folder}` },
    homepage: `${url}/tree/main/packages/${folder}#readme`,
    bugs: { url: `${url}/issues` },
  };
}

/**
 * The 12-digit numbers Launchway's code, tests and documents use as account IDs: placeholders,
 * never a real account.
 */
export const PLACEHOLDER_ACCOUNTS: readonly string[] = [
  "000000000000",
  "111111111111",
  "222222222222",
  "333333333333",
  "444444444444",
  "555555555555",
  "888888888888",
  "999999999999",
  "123456789012",
  "234567890123",
  "345678901234",
  "456789012345",
  "567890123456",
  "210987654321",
  "100000000001",
  "200000000000",
  "200000000001",
  "200000000002",
  "200000000003",
  "300000000003",
];

/** Email domains reserved for examples and tests (RFC 2606), and the ones the tests use. */
export const EXAMPLE_EMAIL_DOMAIN =
  /(^|\.)(example\.(com|net|org)|acme\.io|company\.test)$|\.(test|example|invalid|localhost)$/;

/** A 12-digit number on its own: the shape of an AWS account ID. */
const ACCOUNT_ID = /(?<![0-9A-Za-z])\d{12}(?![0-9A-Za-z])/g;
/** An email address; the first group is its domain. */
const EMAIL = /[A-Za-z0-9._%+-]+@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})\b/g;

/** The environment variable with the exact private values to look for. */
export const PRIVATE_VALUES_VARIABLE = "LAUNCHWAY_PRIVATE_VALUES";

/**
 * The values of LAUNCHWAY_PRIVATE_VALUES: split on newlines and commas, trimmed, NFC-normalized,
 * none empty.
 */
export function privateValuesFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env[PRIVATE_VALUES_VARIABLE] ?? "")
    .split(/[\n,]/)
    .map((value) => value.trim().normalize("NFC"))
    .filter((value) => value !== "");
}

/** The environment for a command the checks run: `process.env` and `extra`, never the values. */
export function childEnv(
  extra: NodeJS.ProcessEnv = {},
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env = { ...base, ...extra };
  delete env[PRIVATE_VALUES_VARIABLE];
  return env;
}

/**
 * Files of a package that are binary on purpose, by path inside the package: they can't be
 * scanned, so each is listed here after a person has looked at it. The twelve packages ship none.
 */
export const BINARY_FILES: readonly string[] = [];

/** A file's text: undefined unless it is valid UTF-8 without a NUL byte. */
export function textOf(bytes: Uint8Array): string | undefined {
  if (bytes.includes(0)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

/** The owner of a GitHub repository given as `<owner>/<repo>`. */
export function githubOwner(repository: string): string {
  const owner = repository.split("/")[0] ?? "";
  if (!/^[A-Za-z0-9-]+$/.test(owner)) {
    throw new Error(`"${repository}" is not a GitHub repository written as <owner>/<repo>.`);
  }
  return owner;
}

export interface ScanRules {
  /** Exact values to look for (LAUNCHWAY_PRIVATE_VALUES). */
  readonly privateValues: readonly string[];
  /** Launchway's GitHub repository, `<owner>/<repo>`. */
  readonly repository: string;
  /** Its owner. */
  readonly owner: string;
}

export interface Finding {
  /** 1-based line of the text where it was found. */
  readonly line: number;
  /** What was found, without the value itself. */
  readonly what: string;
  /** How to fix it. */
  readonly fix: string;
}

function lineAt(text: string, index: number): number {
  let line = 1;
  for (let i = text.indexOf("\n"); i !== -1 && i < index; i = text.indexOf("\n", i + 1)) line++;
  return line;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Everything in `text` that must not be published, in the order of the rules above. A package.json
 * is passed without those of its `repository`, `homepage` and `bugs` fields that are exactly
 * Launchway's (check-packages.ts, privateValueProblems).
 */
export function scanText(raw: string, rules: ScanRules): Finding[] {
  const findings: Finding[] = [];
  const text = raw.normalize("NFC");
  for (const match of text.matchAll(ACCOUNT_ID)) {
    if (PLACEHOLDER_ACCOUNTS.includes(match[0])) continue;
    findings.push({
      line: lineAt(text, match.index),
      what: "a 12-digit number that is not a placeholder account ID",
      fix: "use a placeholder such as 111111111111 or 123456789012 (the list is PLACEHOLDER_ACCOUNTS in dev/private-values.ts; add one there only if no real account can have it)",
    });
  }
  for (const match of text.matchAll(EMAIL)) {
    if (EXAMPLE_EMAIL_DOMAIN.test((match[1] as string).toLowerCase())) continue;
    findings.push({
      line: lineAt(text, match.index),
      what: "an email address outside the example domains",
      fix: "use an address at example.com, example.net or example.org (EXAMPLE_EMAIL_DOMAIN in dev/private-values.ts)",
    });
  }
  const lower = text.toLowerCase();
  rules.privateValues.forEach((value, i) => {
    const index = lower.indexOf(value.normalize("NFC").toLowerCase());
    if (index === -1) return;
    findings.push({
      line: lineAt(lower, index),
      what: `private value #${i + 1} of ${PRIVATE_VALUES_VARIABLE}`,
      fix: "take it out of the package's code (pass it in from the repository's config, or use a placeholder)",
    });
  });
  const owner = new RegExp(`(?<![A-Za-z0-9-])${escapeRegExp(rules.owner)}(?![A-Za-z0-9-])`, "gi");
  for (const match of text.matchAll(owner)) {
    findings.push({
      line: lineAt(text, match.index),
      what: `the GitHub owner "${rules.owner}" (from "repository" in the root package.json), which only the repository, homepage and bugs fields of package.json may name`,
      fix: "take it out, or use a placeholder owner such as example-org",
    });
  }
  return findings;
}

/**
 * What a packed tarball must not hold, read from the tarball itself (dev/tarball.ts), not from an
 * extraction: an entry that is not a regular file or folder under `package/` (a symlink, hard link
 * or device, or a path outside the package), and private values (dev/private-values.ts) in any
 * entry's path or file's contents. An entry is named by its position; its path is shown only when
 * the path itself holds nothing private. dev/release/scan.ts runs this on what publish.yml publishes.
 *
 * Every file must be UTF-8 text without NUL bytes, unless BINARY_FILES lists it: what can't be
 * decoded can't be checked.
 */
export function scanTarball(
  pkg: { readonly name: string; readonly folder: string; readonly tarball?: string },
  rules: ScanRules,
): string[] {
  const where = `${pkg.name} (packages/${pkg.folder})`;
  const found: string[] = [];
  let entries: TarEntry[];
  try {
    entries = readTarball(pkg.tarball as string);
  } catch (error) {
    return [`${where}: the tarball could not be read: ${(error as Error).message}.`];
  }
  for (const entry of entries) {
    const inPath = scanText(entry.name, rules);
    const label =
      inPath.length === 0
        ? `entry #${entry.index} (${entry.name})`
        : `entry #${entry.index} (its path is not shown)`;
    for (const finding of inPath) {
      found.push(
        `${where}: the path of tarball entry #${entry.index} contains ${finding.what}, which must not be published. Fix: ${finding.fix}; rebuild, and check again.`,
      );
    }
    const segments = entry.name.replace(/\/+$/, "").split("/");
    if (
      segments[0] !== "package" ||
      (segments.length < 2 && entry.type !== "directory") ||
      segments.some((segment) => segment === ".." || segment === "." || segment === "") ||
      entry.name.includes("\\")
    ) {
      found.push(
        `${where}: tarball ${label} is not under package/. Fix: publish only files of packages/${pkg.folder}, packed with \`pnpm pack\`.`,
      );
    }
    if (entry.type !== "file" && entry.type !== "directory") {
      found.push(
        `${where}: tarball ${label} is a ${entry.type === "other" ? `special entry (tar type "${entry.flag}")` : entry.type}, not a regular file or folder. Fix: replace it with a regular file in packages/${pkg.folder} (a link can point outside the package once installed).`,
      );
    }
    if (entry.content === undefined) continue;
    const file = segments.slice(1).join("/");
    const shown = inPath.length === 0 ? file : label;
    const text = textOf(entry.content);
    if (text === undefined) {
      if (!BINARY_FILES.includes(file)) {
        found.push(
          `${where}: tarball ${inPath.length === 0 ? `entry #${entry.index} (${file})` : label} is not UTF-8 text (it isn't valid UTF-8, or holds a NUL byte), so it can't be checked for private values. Fix: ship it as UTF-8 text, or, for a real binary asset, add its path to BINARY_FILES in dev/private-values.ts.`,
        );
      }
      continue;
    }
    found.push(...privateValueProblems(where, pkg.folder, file, text, rules, shown));
  }
  return found;
}

/**
 * The rules for the private-value scan. LAUNCHWAY_PRIVATE_VALUES is optional (the scan then has
 * only the general rules, and says so), unless `required`: then an empty one fails, since nothing
 * would stop a deployment's values otherwise. dev/release/scan.ts, which scans the tarballs
 * publish.yml publishes, always requires it.
 *
 * The values are taken out of `env` once read, so no command the checks run inherits them.
 */
export function scanRules(
  repository: string,
  required: boolean,
  env: NodeJS.ProcessEnv = process.env,
  say: (text: string) => void = console.log,
): ScanRules {
  const rules: ScanRules = {
    privateValues: privateValuesFromEnv(env),
    repository,
    owner: githubOwner(repository),
  };
  delete env[PRIVATE_VALUES_VARIABLE];
  if (rules.privateValues.length > 0) {
    say(`looking for the ${rules.privateValues.length} value(s) of LAUNCHWAY_PRIVATE_VALUES too.`);
  } else if (required) {
    throw new CheckFailure(
      `LAUNCHWAY_PRIVATE_VALUES is empty, and the tarballs of a release (dev/release/scan.ts, or --require-private-values) must be checked against it. Fix: in publish.yml, pass the repository secret LAUNCHWAY_PRIVATE_VALUES to the scan job's scan step; if the secret is missing, the owner creates it (dev/release/README.md, "One-time setup"). Locally, set the variable, one value per line.`,
    );
  } else {
    say(
      "LAUNCHWAY_PRIVATE_VALUES is not set: looking only for unknown account IDs, real email addresses and the GitHub owner.",
    );
  }
  return rules;
}

/** The fields of a package's package.json that name Launchway's GitHub repository on purpose. */
const SOURCE_FIELDS = ["repository", "homepage", "bugs"] as const;

/**
 * The problems of one tarball file with private values (dev/private-values.ts), shown as `shown`.
 * In the package's own package.json, the repository, homepage and bugs fields are left out of the
 * scan only when each is exactly what sourceFields() expects for the package: any other value is
 * scanned like the rest. The messages never hold the value found.
 */
export function privateValueProblems(
  where: string,
  folder: string,
  file: string,
  text: string,
  rules: ScanRules,
  shown: string = file,
): string[] {
  let scanned = text;
  let label = shown;
  if (file === "package.json") {
    let manifest: Record<string, unknown> | undefined;
    try {
      manifest = JSON.parse(text) as Record<string, unknown>;
    } catch {
      manifest = undefined;
    }
    if (manifest !== null && typeof manifest === "object") {
      const expected = sourceFields(folder, rules.repository);
      const rest = { ...manifest };
      const left: string[] = [];
      for (const key of SOURCE_FIELDS) {
        if (isDeepStrictEqual(rest[key], expected[key])) {
          delete rest[key];
          left.push(key);
        }
      }
      scanned = JSON.stringify(rest, null, 2);
      label = `${shown} (laid out as JSON with 2 spaces${left.length > 0 ? `, without ${left.join(", ")}, which are Launchway's` : ""})`;
    }
  }
  return scanText(scanned, rules).map(
    (finding) =>
      `${where}: ${label}, line ${finding.line}, contains ${finding.what}, which must not be published. Fix: ${finding.fix}; rebuild, and check again.`,
  );
}
