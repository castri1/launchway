# 0001. Record architecture decisions

- Status: Accepted
- Date: 2026-12-16

## Context

This repository is built by people and by coding agents. Agents start every task with no
memory of earlier work, and people join later without the history of the discussions. Both
need to know why the repository is built the way it is, so that they follow its decisions
instead of re-arguing them, or override them only on purpose.

`docs/design.md` describes the whole design but grows long, and decisions made after it, or
reversals of it, have no obvious place. Pull request descriptions hold some reasons, but they
are hard to find and are not reviewed as a set.

Options considered: keep everything in `design.md`; rely on pull request history; or keep short
decision records in the repository.

## Decision

Keep decision records in `docs/decisions/`, one Markdown file per decision, numbered in order
and following the template in [`README.md`](README.md). A record is added in the same pull
request as the change it explains. Each record names the Well-Architected pillar its trade-off
favours. Accepted records are not rewritten: a new record supersedes an old one.

`AGENTS.md` tells agents to read the relevant records and to add one when a change makes a
decision of this kind.

## Consequences

- Reasons live next to the code, are versioned with it and are reviewed in pull requests.
- Agents and new people can find why something is done a certain way without asking.
- The knowledge model (design.md section 9) can link records to the parts of the repository
  they affect.
- Writing a record takes a few minutes per significant change. Small, local choices don't need
  one.

## Well-Architected pillar favoured

Operational excellence: decisions are documented, reviewed and easy to find.
