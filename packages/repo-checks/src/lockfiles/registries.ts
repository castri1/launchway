/**
 * Which registry pnpm downloads from. A pnpm-lock.yaml entry without a `tarball` URL is
 * downloaded from the registry pnpm is configured with, so the lockfile alone can't show it: the
 * repository's own settings must leave that registry as the npm registry, and nothing may
 * redirect those settings where this check can't follow. Values are shown without credentials,
 * query or fragment, and the values of credential lines are never printed.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { isScalar, parseDocument, visit } from "yaml";
import { NPM_REGISTRY } from "./pnpm-lock.ts";

/** Workspace settings that are not a registry, although their name says "registry". */
const HARMLESS_REGISTRY_SETTINGS: ReadonlySet<string> = new Set(["registrySupportsTimeField"]);
/**
 * Workspace settings that redirect pnpm's configuration where this check can't follow: present
 * at all, they fail.
 */
const UNFOLLOWABLE_SETTINGS: ReadonlyMap<string, string> = new Map([
  ["include", "delegates settings to other files"],
  ["configDependencies", "installs config dependencies, whose hooks can change the registries"],
  ["pnpmfile", "names a pnpmfile, whose hooks can change the registries"],
  ["globalPnpmfile", "names a pnpmfile, whose hooks can change the registries"],
  ["updateConfig", "changes pnpm's settings, the registries included"],
  ["pnprServer", "delegates installs to a pnpr server"],
  ["userconfig", "reads settings from another file"],
  ["globalconfig", "reads settings from another file"],
]);
/** Files at the root that pnpm loads as hooks. */
const PNPMFILES = [".pnpmfile.cjs", ".pnpmfile.mjs"];
const ASK = "Remove it, or ask the platform owners.";

/**
 * The only `.npmrc` settings allowed besides `registry`, `@<scope>:registry` and credentials for
 * the npm registry: harmless ones found in practice, each with the values it may take.
 */
export const NPMRC_ALLOWED: ReadonlyMap<string, readonly string[]> = new Map([
  ["strict-ssl", ["true"]],
  ["save-exact", ["true", "false"]],
  ["auto-install-peers", ["true", "false"]],
]);
/** Why some `.npmrc` settings fail, beyond not being allowed. */
const NPMRC_REASONS: ReadonlyMap<string, string> = new Map([
  ["pnpmfile", "loads hooks that can change the registries"],
  ["global-pnpmfile", "loads hooks that can change the registries"],
  ["config-dependencies", "installs config dependencies, whose hooks can change the registries"],
  ["userconfig", "reads settings from another file"],
  ["globalconfig", "reads settings from another file"],
  ["include", "delegates settings to other files"],
  ["npmrc-auth-file", "reads settings from another file"],
]);
const PLACEHOLDER = "${";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True for the npm registry's URL, with or without its trailing slash. */
export function isNpmRegistry(value: unknown): boolean {
  return value === NPM_REGISTRY || value === NPM_REGISTRY.slice(0, -1);
}

/** A value safe to print: a URL without credentials, query or fragment. */
export function shown(value: unknown): string {
  if (typeof value !== "string") return "a value that is not a URL";
  try {
    const url = new URL(value);
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch {
    return "a value that is not a URL";
  }
}

function notNpm(file: string, setting: string, value: unknown): string {
  return `${file}: ${setting} points to ${shown(value)}, not the npm registry (${NPM_REGISTRY}). pnpm downloads every package that pnpm-lock.yaml lists without a tarball URL from it, and the lockfile doesn't show that: remove the setting (without one, pnpm uses the npm registry).`;
}

/** Every string inside a value, with its path: `namedRegistries.work`. */
function strings(value: unknown, at: string): [string, string][] {
  if (typeof value === "string") return [[at, value]];
  if (Array.isArray(value)) return value.flatMap((item, i) => strings(item, `${at}[${i}]`));
  if (isRecord(value)) return Object.entries(value).flatMap(([k, v]) => strings(v, `${at}.${k}`));
  return [];
}

/**
 * Reads pnpm-workspace.yaml so that what this check reads is what pnpm reads: invalid YAML,
 * duplicate keys, anchors, aliases and merge keys fail (pnpm's YAML reader and this one might
 * resolve them differently). `data` is what could be read, for the other checks.
 */
export function parseWorkspaceYaml(
  text: string,
  file = "pnpm-workspace.yaml",
): { data: unknown; problems: string[] } {
  const document = parseDocument(text, { uniqueKeys: true, merge: false });
  const problems: string[] = [];
  const error = document.errors[0];
  if (error !== undefined) {
    const detail = (error.message.split("\n")[0] ?? "").replace(/:$/, "");
    problems.push(
      `${file}: is not valid YAML (${detail}). Fix it, so that pnpm and this check read the same settings.`,
    );
  }
  const anchors = new Set<string>();
  const aliases = new Set<string>();
  let merges = 0;
  visit(document, {
    Alias(_, alias) {
      aliases.add(`*${alias.source}`);
    },
    Node(_, node) {
      if (node.anchor !== undefined) anchors.add(`&${node.anchor}`);
    },
    Pair(_, pair) {
      if (isScalar(pair.key) && pair.key.value === "<<") merges++;
    },
  });
  const uses = [
    anchors.size > 0 ? `anchors (${[...anchors].join(", ")})` : "",
    aliases.size > 0 ? `aliases (${[...aliases].join(", ")})` : "",
    merges > 0 ? "merge keys (<<)" : "",
  ].filter((use) => use !== "");
  if (uses.length > 0) {
    problems.push(
      `${file}: uses YAML ${uses.join(", ")}, which this check refuses so that it reads exactly what pnpm reads. Write every value out in full.`,
    );
  }
  let data: unknown;
  try {
    data = document.toJS();
  } catch {
    data = undefined;
  }
  return { data, problems };
}

/** The registry settings of pnpm-workspace.yaml, as `parseWorkspaceYaml()` read them. */
export function checkWorkspaceRegistries(data: unknown, file = "pnpm-workspace.yaml"): string[] {
  if (!isRecord(data)) return [];
  const problems: string[] = [];
  for (const [key, value] of Object.entries(data)) {
    const unfollowable = UNFOLLOWABLE_SETTINGS.get(key);
    if (unfollowable !== undefined) {
      problems.push(`${file}: ${key} ${unfollowable}, which this check can't follow. ${ASK}`);
      continue;
    }
    if (!/registr/i.test(key) || HARMLESS_REGISTRY_SETTINGS.has(key)) continue;
    if (key === "registry") {
      if (!isNpmRegistry(value)) problems.push(notNpm(file, key, value));
    } else if (key === "registries" && isRecord(value)) {
      // Two shapes: scope → URL (`default: https://…`), or URL → options (`scopes`, `prefix`, …).
      for (const [entry, options] of Object.entries(value)) {
        if (typeof options === "string") {
          if (!isNpmRegistry(options)) problems.push(notNpm(file, `registries.${entry}`, options));
        } else if (isRecord(options) || options === null) {
          if (!isNpmRegistry(entry)) problems.push(notNpm(file, "registries", entry));
        } else {
          problems.push(`${file}: registries.${entry} has a shape this check can't read. ${ASK}`);
        }
      }
    } else if (key === "namedRegistries" || key === "registriesByScope") {
      for (const [at, url] of strings(value, key)) {
        if (!isNpmRegistry(url)) problems.push(notNpm(file, at, url));
      }
    } else {
      problems.push(`${file}: ${key} is a registry setting this check doesn't know. ${ASK}`);
    }
  }
  return problems;
}

/**
 * An `.npmrc`, failing closed: only `registry` and `@<scope>:registry` (the npm registry),
 * credentials for the npm registry (`//registry.npmjs.org/:…`), and the settings in
 * `NPMRC_ALLOWED`. No `${…}` placeholders and no ini sections. The values of credential lines
 * are never printed.
 */
export function checkNpmrc(text: string, file: string): string[] {
  const problems: string[] = [];
  const allowed = `registry, @<scope>:registry, credentials for registry.npmjs.org, ${[
    ...NPMRC_ALLOWED.keys(),
  ].join(", ")}`;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.startsWith("[")) {
      problems.push(`${file}: has an ini section, which this check can't read. ${ASK}`);
      continue;
    }
    const eq = line.indexOf("=");
    const key = (eq === -1 ? line : line.slice(0, eq)).trim();
    const value = (eq === -1 ? "true" : line.slice(eq + 1)).trim().replace(/^(["'])(.*)\1$/, "$2");
    const lower = key.toLowerCase();
    if (key.startsWith("//")) {
      const host = lower.slice(2).split("/")[0] ?? "";
      if (host !== "registry.npmjs.org") {
        problems.push(
          `${file}: ${key} sets credentials or TLS for another registry (${host}), which only matters if pnpm installs from it. ${ASK}`,
        );
      } else if (line.includes(PLACEHOLDER)) {
        problems.push(
          `${file}: ${key} uses an environment variable placeholder, so what pnpm reads depends on an environment this check can't see. Keep credentials in your own ~/.npmrc or in CI's environment, not in the repository.`,
        );
      }
      continue;
    }
    if (line.includes(PLACEHOLDER)) {
      problems.push(
        `${file}: ${key} uses an environment variable placeholder, so what pnpm reads depends on an environment this check can't see. Write the value out, or remove the setting.`,
      );
      continue;
    }
    if (/^(?:@[^:\s]+:)?registry$/.test(lower)) {
      if (!isNpmRegistry(value)) problems.push(notNpm(file, key, value));
      continue;
    }
    const values = NPMRC_ALLOWED.get(lower);
    if (values !== undefined) {
      if (!values.includes(value.toLowerCase())) {
        const why =
          lower === "strict-ssl" ? ": with false, any server could answer for the registry" : "";
        const forms = values.map((v) => `${key}=${v}`).join(" or ");
        problems.push(`${file}: ${key} may only be ${forms}${why}. ${ASK}`);
      }
      continue;
    }
    const reason = NPMRC_REASONS.get(lower);
    const what =
      reason === undefined
        ? "is not a setting this check allows"
        : `${reason}, which this check can't follow`;
    problems.push(`${file}: ${key} ${what} (.npmrc may set only ${allowed}). ${ASK}`);
  }
  return problems;
}

/** pnpm-workspace.yaml, the root's pnpmfiles, and the `.npmrc` of the root and of every project. */
export function checkRegistrySettings(
  root: string,
  workspace: unknown,
  projectDirs: readonly string[],
): string[] {
  const problems = checkWorkspaceRegistries(workspace);
  for (const pnpmfile of PNPMFILES) {
    if (existsSync(path.join(root, pnpmfile))) {
      problems.push(
        `${pnpmfile}: pnpm loads it as hooks, which can change the registries, and this check can't follow them. ${ASK}`,
      );
    }
  }
  for (const dir of ["", ...projectDirs]) {
    const file = path.posix.join(dir, ".npmrc");
    const full = path.join(root, file);
    if (existsSync(full)) problems.push(...checkNpmrc(readFileSync(full, "utf8"), file));
  }
  return problems;
}
