# Decision records

A decision record explains one decision about how this repository is built: what was decided,
why, and what follows from it. Records let people and agents learn why things are the way they
are, without digging through old pull requests. The overall design is in
[`../design.md`](../design.md); a record captures a single decision in more depth, or one made
after the design.

## When to write one

Write a record when a change:

- picks one option over others that were reasonable (a service, a library, a pattern);
- sets a rule that other changes must follow;
- accepts a trade-off between Well-Architected pillars, such as cost over availability;
- reverses or replaces an earlier decision.

Small, local choices that the code explains on its own don't need one.

## How

- One file per decision, named `NNNN-short-title.md`: a four-digit number, one higher than the
  last, and a title in lowercase words joined by hyphens. Example: `0002-nat-off-by-default.md`.
- Add it in the same pull request as the change it explains.
- Records are not edited once accepted, except to fix typos or update the status. To change a
  decision, write a new record and mark the old one `Superseded by NNNN`.
- Status is one of: `Proposed`, `Accepted`, `Superseded by NNNN`, `Deprecated`.

## Template

```markdown
# NNNN. Title

- Status: Proposed
- Date: YYYY-MM-DD

## Context

What problem or question this answers, and the facts and constraints that matter.
Name the options that were considered.

## Decision

What we will do, stated plainly.

## Consequences

What becomes easier, what becomes harder, what it costs, and what must be done next.

## Well-Architected pillar favoured

The pillar this decision favours, and the one it trades away, if any. For example:
"Cost optimization, over reliability: NAT is off, so private subnets have no internet access."
```

## Records

| Number | Title | Status |
|---|---|---|
| [0001](0001-record-architecture-decisions.md) | Record architecture decisions | Accepted |
| [0002](0002-generators.md) | What the generators create | Accepted |
| [0003](0003-build-compute.md) | The compute pipeline steps run on | Accepted |
| [0004](0004-change-set-role.md) | Prepare change sets with a role that can't deploy | Accepted |
| [0005](0005-packages.md) | Launchway's code lives in packages/ and is given the repository's config | Accepted |
| [0006](0006-package-builds.md) | Launchway's packages are published as compiled JavaScript, packed by pnpm | Accepted |
| [0007](0007-lockstep-versions-and-e2e.md) | Launchway's packages share one version and are tested end to end against a local registry | Accepted |
| [0008](0008-preset.md) | New repositories are written from this repository's files, with listed edits | Accepted; superseded in part by 0010 |
| [0009](0009-publishing.md) | Launchway is published from GitHub Actions with npm trusted publishing and provenance | Proposed |
| [0010](0010-templates-in-launchway-nx.md) | New repositories are written from templates kept in @launchway/nx | Accepted |
| [0011](0011-explicit-production.md) | Production is marked in the config, and other approvals are chosen | Accepted |
| [0012](0012-github-setup-and-next-steps.md) | New repositories get their next steps as a file, and a command that sets up GitHub | Accepted |
| [0013](0013-well-architected-as-design-philosophy.md) | The Well-Architected Framework as a design philosophy | Accepted |
