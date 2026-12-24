/**
 * The GitHub setting every Launchway repository needs and can't hold in its own files: the
 * ruleset that protects `main`. `pnpm github:setup` (`launchway github setup`, in @launchway/nx)
 * creates it, and a new repository's NEXT-STEPS.md shows the command to create it by hand, so
 * both come from here.
 */

/**
 * The body of `POST /repos/{owner}/{repo}/rulesets` (docs.github.com/en/rest/repos/rules):
 * changes reach the default branch only through a pull request approved by a code owner, and
 * the branch can't be force-pushed or deleted. `pull_request` needs all five parameters.
 *
 * Repository admins (repository role 5) may bypass it on pull requests only
 * (`bypass_mode: pull_request`): GitHub doesn't let people approve their own pull requests, so a
 * repository with a single owner could otherwise merge nothing. They still can't push to the
 * branch directly, and each bypass is recorded. A team with a second code owner can remove the
 * bypass in the repository's settings.
 */
export const MAIN_RULESET_JSON = `{
  "name": "main",
  "target": "branch",
  "enforcement": "active",
  "bypass_actors": [{"actor_id": 5, "actor_type": "RepositoryRole", "bypass_mode": "pull_request"}],
  "conditions": {"ref_name": {"include": ["~DEFAULT_BRANCH"], "exclude": []}},
  "rules": [
    {"type": "deletion"},
    {"type": "non_fast_forward"},
    {"type": "pull_request", "parameters": {
      "required_approving_review_count": 1,
      "require_code_owner_review": true,
      "dismiss_stale_reviews_on_push": false,
      "require_last_push_approval": false,
      "required_review_thread_resolution": false
    }}
  ]
}`;

/**
 * The command that creates the ruleset, one line each: `gh api` reads the body from a here
 * document. In a shell the closing `EOF` must start its line: when printing the lines indented,
 * leave it out of the indent.
 */
export function mainRulesetCommand(owner: string, repo: string): string[] {
  return [
    `gh api --method POST repos/${owner}/${repo}/rulesets --input - <<'EOF'`,
    ...MAIN_RULESET_JSON.split("\n"),
    "EOF",
  ];
}

/** Why `main` is protected, in one sentence. */
export const MAIN_RULESET_WHY =
  "Without it CODEOWNERS is only advisory, and any push to main starts the pipelines.";
