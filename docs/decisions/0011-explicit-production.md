# 0011. Production is marked in the config, and other approvals are chosen

- Status: Accepted
- Date: 2026-12-23

## Context

Environments are an ordered list in `platform/config/environments.ts`, and the last one was
production: it got an approval before it, and the patterns gave its resources deletion
protection and backups. Production was inferred from its position. So an environment that comes
after production, such as `dr` or a `sandbox`, would become production itself, and the real
production would lose its approval and protections. `create-launchway` also gave no way to
choose other approvals than the last environment's.

The owner first asked for environments deployed side by side, such as `prod + sandbox`, where
sandbox gets each change without waiting for prod's approval. That was not adopted. CodePipeline
runs stages one after another and holds one execution per stage: environments in a shared stage
run as parallel actions, so prod's approval waits for the sandbox deploy, a failed sandbox
deploy stops the stage before prod's approval, and while a run waits at prod's approval newer
runs wait before the stage, so sandbox gets them only once the approval is answered. The order
`staging → sandbox → prod` already gives sandbox every change, as soon as staging has passed.
True independence would need a second pipeline per unit, with its own artifacts and approvals
and the risk of deploying different commits: more than the need justifies.

## Decision

- **`production: true`** marks production on an environment. `isProduction()` is true for the
  environments that set it. Several can, and environments may come after production. When none
  sets it, the last environment is production, so repositories created before this change keep
  working without a migration.
- **No silent move.** When no environment sets `production`, the config check fails, saying to
  mark production, if an environment named `prod` or `production` comes before the last one, or
  if an earlier environment has `approvalBefore` while the last one doesn't (0.1.0 and 0.2.0
  wrote it only on production, so `staging → live → dr` means `dr` was added after `live`).
  Without these checks, adding `dr` after production in an older repository would make `dr`
  production. When some environment is marked, an environment named `prod` or `production`
  must be marked too, or renamed.
- **Approvals.** Production always needs one. `approvalBefore: true` adds one before any other
  environment, as before. New repositories write both `production: true` and
  `approvalBefore: true` on production, so production keeps its approval if one of the two is
  removed by mistake.
- **The CLI.** The environments named `prod` or `production` are production without a
  question (both, when both are there); otherwise the CLI asks which one is (`--production`),
  defaulting to the last, which is what the config falls back to. Since the config refuses an
  environment with one of those names left unmarked while another is marked, the CLI refuses
  (exit code 2) a `--production` or an answers file that chooses another one. It then
  asks which other environments need an approval (`--approval`), none by default. Flags replace
  the answers file's production marks and approvals.
- **Pipelines and release tools are unchanged.** They read `isProduction()` and
  `needsApproval()`; for every config without `production`, they produce exactly what they did
  before (a test pins the pipeline templates of 0.2.0).

## Consequences

- A repository can keep environments after production, such as `staging → prod → dr`, by marking
  prod.
- Older repositories that never add an environment after production need nothing. One that
  does gets a clear error asking to add `production: true`. So does an older repository that
  moved its approval from the last environment to an earlier one (`approvalBefore` on staging,
  none on prod): the check can't tell it from an environment added after production.
- A sandbox that should get every change goes before prod: `staging → sandbox → prod`. Its
  failures then stop that run before prod, as any earlier environment's do.

## Well-Architected pillar favoured

Security and reliability: production, with its approval, deletion protection and backups, is
named rather than inferred from its place in the list, and can't move by accident. Nothing is
traded away; the cost is one more field in the config.
