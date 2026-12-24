/**
 * Writing the repository's numeric IDs into `platform/config/environments.ts`, as
 * `devops.github.ids`. The file belongs to the repository, so the change is surgical: only the
 * `github: { owner, repo }` entry of this repository (and the comment the preset writes above it)
 * changes, and anything unexpected leaves the file alone and says what to write by hand.
 */
import type { GitHubRepository } from "@launchway/config";

/** The file, relative to the repository root, that holds `devops.github`. */
export const ENVIRONMENTS_FILE = "platform/config/environments.ts";

export type GitHubIds = NonNullable<GitHubRepository["ids"]>;

/** The comment the preset writes above `github:` while the IDs are unknown, one line each. */
const COMMENT_BEFORE = [
  "// If GitHub signs this repository's OIDC tokens with its immutable subject, add",
  "// `ids: { owner: <owner id>, repo: <repo id> }` (see `GitHubRepository` in @launchway/config).",
];
/** The comment the preset writes above `github:` when it knows the IDs. */
const COMMENT_AFTER =
  "// This repository's OIDC tokens use GitHub's immutable subject, with these IDs.";

/** `github: { owner: "…", repo: "…" }`, with no `ids`, over one line or several. */
const GITHUB_ENTRY = /^([ \t]*)github:\s*\{\s*owner:\s*"([^"\n]*)",\s*repo:\s*"([^"\n]*)",?\s*\}/gm;

/** The `ids` line to write by hand, when the file can't be changed safely. */
export function idsEntry(github: GitHubRepository, ids: GitHubIds): string {
  return `github: { owner: ${JSON.stringify(github.owner)}, repo: ${JSON.stringify(github.repo)}, ids: { owner: ${ids.owner}, repo: ${ids.repo} } }`;
}

export type IdsEdit =
  | { readonly status: "written"; readonly text: string }
  /** No single `github: { owner, repo }` entry for this repository: change nothing. */
  | { readonly status: "not-found" };

/**
 * `text` (environments.ts) with `ids` added to this repository's `github` entry. Not found when
 * the entry is missing, appears more than once, already has other keys, or names another
 * repository: the caller then says what to write by hand.
 */
export function addGitHubIds(text: string, github: GitHubRepository, ids: GitHubIds): IdsEdit {
  const matches = [...text.matchAll(GITHUB_ENTRY)];
  const [match] = matches;
  if (matches.length !== 1 || match === undefined) return { status: "not-found" };
  const [whole, indent = "", owner, repo] = match;
  if (owner !== github.owner || repo !== github.repo) return { status: "not-found" };
  let start = match.index;
  let replacement = `${indent}${idsEntry(github, ids)}`;
  // The preset's comment, directly above: it says the IDs are still to be added.
  const before = text.slice(0, start);
  const comment = COMMENT_BEFORE.map((line) => `${indent}${line}\n`).join("");
  if (before.endsWith(comment)) {
    start -= comment.length;
    replacement = `${indent}${COMMENT_AFTER}\n${replacement}`;
  }
  return {
    status: "written",
    text: `${text.slice(0, start)}${replacement}${text.slice(match.index + whole.length)}`,
  };
}
