import { execFileSync } from "node:child_process";

function git(root: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 256 * 1024 * 1024,
    });
  } catch {
    return undefined;
  }
}

function commitOf(root: string, ref: string): string | undefined {
  return git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])?.trim() || undefined;
}

export type Base =
  { found: true; sha: string; description: string } | { found: false; reason: string };

/** Thrown when `--base` names a ref that does not exist. */
export class BaseNotFoundError extends Error {}

/**
 * Finds the commit to compare with: `--base <ref>` if given, else the merge-base of HEAD with
 * origin/main (or main, if there is no origin/main).
 */
export function resolveBase(root: string, explicit?: string): Base {
  if (explicit !== undefined) {
    const sha = commitOf(root, explicit);
    if (!sha) {
      throw new BaseNotFoundError(
        `the base ref "${explicit}" does not exist in this clone. Fix: fetch it first ` +
          `(for example \`git fetch origin ${explicit.replace(/^origin\//, "")}\`; in GitHub Actions ` +
          "check out with fetch-depth: 0), or pass an existing ref with --base.",
      );
    }
    return { found: true, sha, description: `${explicit} (${sha.slice(0, 12)})` };
  }
  if (git(root, ["rev-parse", "--git-dir"]) === undefined) {
    return { found: false, reason: "this folder is not a git repository" };
  }
  const head = commitOf(root, "HEAD");
  if (!head) return { found: false, reason: "the repository has no commits yet" };
  for (const branch of ["origin/main", "main"]) {
    if (!commitOf(root, branch)) continue;
    const sha = git(root, ["merge-base", "HEAD", branch])?.trim();
    if (sha)
      return { found: true, sha, description: `merge-base with ${branch} (${sha.slice(0, 12)})` };
  }
  return {
    found: false,
    reason: "there is no main or origin/main branch with history shared with HEAD",
  };
}

/** Lists every file in the commit, as repository-relative paths. */
export function listFilesAt(root: string, sha: string): string[] {
  const output = git(root, ["ls-tree", "-r", "-z", "--name-only", sha]) ?? "";
  return output.split("\0").filter((file) => file !== "");
}

/** Reads a file as it was in the commit. */
export function readFileAt(root: string, sha: string, file: string): string {
  const content = git(root, ["show", `${sha}:${file}`]);
  if (content === undefined) throw new Error(`cannot read ${file} at ${sha}`);
  return content;
}
