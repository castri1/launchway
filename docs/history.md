# Launchway: how it was built

> Launchway's development history. Unlike [`design.md`](design.md) and the decision records, this
> file is **not** copied into the repositories Launchway creates (`docs/launchway/`): it describes
> how Launchway got here, not how a Launchway repository works. The current design is
> `design.md`; the reasons behind later changes are in [`decisions/`](decisions/README.md).

## The design came first

`design.md` was written first, as a draft for review, before any code. Its open questions were
resolved before phase 1 started (design.md section 11). The first version was a toy example, the
`orders` domain (a TypeScript API and a Python worker sharing one event), built by hand to prove
the patterns, the account setup and the pipelines together; it later became the example that
`npx create-launchway --example` generates (design.md section 8).

## Phases

| Phase | Work | Done when |
|---|---|---|
| 1 | Repository skeleton, tooling, checks, agent instructions | Lint, types and tests pass for an empty TypeScript and an empty Python library, the contract check rejects a breaking change, the agent instructions and AWS plugin are in place, and the pull request security checks run |
| 2 | Toy example, patterns, knowledge model, Well-Architected checks | Tests pass, the CloudFormation templates are generated locally and pass `cdk-nag`, the knowledge model correctly describes the toy example, and `/well-architected` reviews one project |
| 3 | Account setup | devops and staging are deployed from a laptop with the security baseline, and turning an optional security module on and off changes only its own stack |
| 4 | Pipelines, feature flags, release status | A merge deploys the toy example to staging, the table in design.md section 8 holds, and a flag can be turned on per environment |
| 5 | Prod, generators, terminal approval | A new project reaches prod using only the generator, a merge and `pnpm release:approve`. Generators in this phase: `domain`, `project` (`--kind api\|worker`, `--lang ts\|python`) and `event`; `migration`, `frontend` and `site` come with the SQL and sites patterns |
| 6 | Launchway | `npx create-launchway` creates a new repository that passes its checks, and `pnpm launchway update` applies a change to it |

Phases 1 and 2 didn't need any AWS account.

- **After the phase 2 review**, the patterns got the defaults listed under "Other defaults" in
  design.md section 7: prod retains queues and tables, every pattern alarm notifies the alerts
  topic, an API's `basePath` is required and unique, API Gateway's own error responses carry
  CORS headers, and every stack must be built with `launchwayApp()` so `cdk-nag` can't be skipped.
- **Phases 3 to 5 ran against real AWS accounts**: what they found is in design.md section 12,
  "What has been tested".
- **Launchway was extracted last** (phase 6), once each pattern had been proven in a real
  repository. Until then Launchway and its first deployment shared one repository: the packages
  moved into `packages/` and were given the repository's config (decision 0005), were built for
  npm (0006, 0007), and new repositories were first written from that repository's own files
  (0008), then from templates kept in `@launchway/nx` (0010), so that Launchway could move to its
  own repository and the deployment could install it from npm like any other Launchway
  repository.
