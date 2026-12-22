/** The git commands the release tools need, through a `CommandRunner` so tests can fake them. */
import type { CommandRunner } from "@launchway/platform-shared";

/** `github.event.before` on the first push to a branch, and on a new repository. */
export function isZeroSha(sha: string): boolean {
  return /^0+$/.test(sha);
}

export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

/** Runs git and returns its trimmed output; throws with git's own message when it fails. */
export async function git(
  runner: CommandRunner,
  args: readonly string[],
  cwd?: string,
): Promise<string> {
  const result = await runner.run("git", args, { capture: true, ...(cwd ? { cwd } : {}) });
  if (result.status !== 0) {
    const message = result.stderr.trim() || result.stdout.trim() || `exit code ${result.status}`;
    throw new Error(`\`git ${args.join(" ")}\` failed: ${message}`);
  }
  return result.stdout.trim();
}

/** The full SHA of a commit, or undefined when this clone doesn't have it. */
export async function resolveCommit(
  runner: CommandRunner,
  ref: string,
  cwd?: string,
): Promise<string | undefined> {
  const result = await runner.run("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
    capture: true,
    ...(cwd ? { cwd } : {}),
  });
  const sha = result.stdout.trim();
  return result.status === 0 && /^[0-9a-f]{40}$/.test(sha) ? sha : undefined;
}

/** Whether `ancestor` is `descendant` or one of its ancestors (`git merge-base --is-ancestor`). */
export async function isAncestor(
  runner: CommandRunner,
  ancestor: string,
  descendant: string,
  cwd?: string,
): Promise<boolean> {
  const result = await runner.run("git", ["merge-base", "--is-ancestor", ancestor, descendant], {
    capture: true,
    ...(cwd ? { cwd } : {}),
  });
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw new Error(
    `\`git merge-base --is-ancestor ${ancestor} ${descendant}\` failed: ${result.stderr.trim()}`,
  );
}

/** The files that differ between two commits (paths relative to the repository root). */
export async function changedFiles(
  runner: CommandRunner,
  base: string,
  head: string,
  cwd?: string,
): Promise<string[]> {
  const output = await git(runner, ["diff", "--name-only", "--no-renames", base, head], cwd);
  return output.split("\n").filter(Boolean);
}

/**
 * Writes the files of a commit into `target` (which must exist) with `git archive`, without
 * touching the working tree, the index or the list of worktrees.
 */
export async function extractCommit(
  runner: CommandRunner,
  sha: string,
  target: string,
  archive: string,
  cwd?: string,
): Promise<void> {
  await git(runner, ["archive", "--format=tar", "-o", archive, sha], cwd);
  const result = await runner.run("tar", ["-xf", archive, "-C", target], { capture: true });
  if (result.status !== 0) {
    throw new Error(`could not unpack ${archive}: ${result.stderr.trim()}`);
  }
}
