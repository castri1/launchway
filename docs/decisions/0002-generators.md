# 0002. What the generators create

- Status: Accepted
- Date: 2026-12-21

## Context

Phase 5 needs a new domain, project or event to be created with one command, by people and by
agents, and to pass `pnpm check` without hand edits (design.md sections 9 and 10). The
generators (`pnpm new …`, the Nx plugin `@launchway/nx` in `tools/generators`) had to settle a
few choices that the design leaves open:

- the base path of a generated API: `ProjectApi` accepts `<domain>` or `<domain>/<sub-path>`,
  and two APIs may not share one;
- the route a generated API starts with: any route becomes part of its contract, and removing
  it later is a breaking change that `pnpm check:contracts` rejects;
- which events a generated worker may subscribe to;
- an event's `source` is `<domain>.<project>`, but a new domain has no projects yet;
- the patterns create alarms by default, and alarms beyond the account's first ten cost
  $0.10 a month each.

## Decision

- **APIs are mounted at `<domain>/<project>`.** Every generated API gets a base path no other
  API can have, so a domain can hold several. A project that should own the domain's root path
  (`/<domain>`, as `orders-api` does) changes it by hand before its first release.
- **APIs start with `GET /health`** (IAM authorization, `{"status": "ok"}`): a route worth
  keeping, so merging the generated project as it is doesn't commit to a placeholder.
- **Workers may subscribe to another domain's event** with `--event <domain>/<EventName>`. They
  import that domain's `libs/contracts`, which the dependency rules allow, and nothing else.
- **`pnpm new event` needs the publishing project** (`--producer`) unless the domain has
  exactly one project; the project may not exist yet. The generator never guesses the source.
- **Generated projects keep the patterns' default alarms**: two for an API, three for a worker.
  They are free within the account's first ten alarms. The generator prints this cost first
  after it runs, and each project's README says so; an agent gets the person's yes before
  merging (AGENTS.md hard rule 2).
- **Generators run the follow-up commands themselves** (`pnpm install`, `uv lock`,
  `uv sync --locked`, the contracts' generate script, Biome and Ruff), so the files they write
  are already formatted and locked. `pnpm knowledge` stays a separate step: it synthesizes every
  project, which is slow, and its result is committed.

## Consequences

- A new project reaches its pipeline with one command and a merge; nothing is copied by hand.
- Generated domains carry a copy of the contracts' generate script that reads the domain from
  its folder; `domains/orders` keeps its own copy unchanged.
- Domains get a `/domains/<domain>/` line in CODEOWNERS, owned by the platform owners until the
  domain's team exists.
- An event schema must be finished before its first merge: after that, only additive changes
  pass `pnpm check:contracts`. The generator prints this.

## Well-Architected pillar favoured

Operational excellence (consistent, checked projects from one command, alarms on by default),
over cost optimization: each generated project adds two or three alarms, which cost $0.10 a
month each once an account has more than ten.
