// Reads .github/CODEOWNERS and answers "who owns this path?" with GitHub's rules: patterns
// follow gitignore syntax, and the last matching pattern wins.
// https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners
import type { CodeownersRule } from "./catalog.ts";

/** The rules of a CODEOWNERS file, in file order. Comments and blank lines are skipped. */
export function parseCodeowners(text: string): CodeownersRule[] {
  const rules: CodeownersRule[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\s#.*$/, "").trim();
    if (line === "" || line.startsWith("#")) continue;
    const [pattern, ...owners] = line.split(/\s+/);
    if (pattern !== undefined) rules.push({ pattern, owners });
  }
  return rules;
}

/**
 * The rule that decides the owners of a repository-relative path, or undefined if none
 * matches. A path ending in `/` is a folder.
 */
export function matchCodeowners(
  rules: readonly CodeownersRule[],
  file: string,
): CodeownersRule | undefined {
  const normalized = file.replace(/^\.?\/+/, "");
  let found: CodeownersRule | undefined;
  for (const rule of rules) {
    if (patternToRegExp(rule.pattern).test(normalized)) found = rule;
  }
  return found;
}

/** The owners of a path: the last matching rule's owners, or none. */
export function ownersOf(rules: readonly CodeownersRule[], file: string): string[] {
  return [...(matchCodeowners(rules, file)?.owners ?? [])];
}

/** gitignore-style pattern to a regular expression over repository-relative paths. */
export function patternToRegExp(pattern: string): RegExp {
  const dirOnly = pattern.endsWith("/");
  const body = pattern.replace(/^\//, "").replace(/\/$/, "");
  // A slash at the start or in the middle anchors the pattern to the repository root.
  const anchored = pattern.startsWith("/") || body.includes("/");
  let source = "";
  for (let i = 0; i < body.length; i++) {
    const char = body.charAt(i);
    if (body.startsWith("**/", i)) {
      source += "(?:.*/)?";
      i += 2;
    } else if (body.startsWith("/**", i) && i + 3 === body.length) {
      source += "(?:/.*)?";
      i += 2;
    } else if (body.startsWith("**", i)) {
      source += ".*";
      i += 1;
    } else if (char === "*") {
      source += "[^/]*";
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  const prefix = anchored ? "^" : "^(?:.*/)?";
  // A pattern also matches everything inside a matching folder.
  const suffix = dirOnly ? "/.*$" : "(?:/.*)?$";
  return new RegExp(prefix + source + suffix);
}
