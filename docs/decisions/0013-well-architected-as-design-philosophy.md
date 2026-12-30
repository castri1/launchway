# 0013. The Well-Architected Framework as a design philosophy

- Status: Accepted
- Date: 2026-12-30

## Context

Launchway promised from the start that its repositories follow the AWS Well-Architected
Framework (design.md section 2, decision 13). In practice, the texts that carried that promise
described the pillars through particular technologies. Design.md section 9 had one table row
per pillar with the services the patterns use (ARM Lambdas, CloudFront caching, dead-letter
queues). The `/well-architected` skill's checks per pillar were mostly about Lambda, SQS and
DynamoDB: ARM64, queue visibility timeouts, `Scan`, the 29-second API Gateway limit. Each
project's README had notes only for an API or a worker, and `AGENTS.md` only listed the pillar
names.

So a pillar read as "what the patterns already do", and some pillars were reduced to one or two
technical facts (sustainability to "ARM, scale to zero"). Anything Launchway has no pattern for,
such as a container service, a data pipeline or a batch job, had no guidance at all. Agents follow
what they read: given a technology checklist, they check the technology, not the design.

The options considered:

- **Keep the checklists, and add more** for each new kind of workload. Every list would still
  define the pillars through what Launchway happens to ship, and would always be behind.
- **Drop the specifics** and only name the pillars. Short, but it loses useful facts about the
  generated code, and the names alone give no guidance.
- **State the framework once, in general terms, and treat specifics as examples.** Chosen.

## Decision

- The Well-Architected Framework is the **design philosophy** for anything built in a Launchway
  repository, whatever its shape. Every design considers all six pillars, names the trade-off it
  makes and the pillar that trade-off favours, and records significant trade-offs in a decision
  record.
- **Design.md section 9 holds the one general statement**: each pillar's intent and its
  design principles, following the framework's own wording and phrased for any workload, then
  how the philosophy is used. The four levels (defaults in the patterns, checks on every build,
  guidance when designing, reviews on demand) stay. The table of technologies becomes "How
  Launchway's own patterns apply it today (examples)", after the general part. The
  subsection keeps its heading, "Well-Architected by default", on purpose: older repositories'
  `AGENTS.md` and the migration below refer to it by that name.
- `AGENTS.md` tells agents to design whatever they are asked to build with all six pillars in
  mind, and links to section 9, with no technology examples.
- The `/well-architected` skill asks general questions per pillar, with comparable depth for all
  six, and translates them to the technologies the reviewed project uses, from evidence. Checks
  specific to Launchway's patterns remain only as labelled examples.
- Each project's README starts its "Well-Architected notes" with the same general questions for
  every kind of project, then lists the facts of its generated starting point, which may stay
  specific because they describe the generated code.
- Repositories created before this change get the new `AGENTS.md` bullet, the new skill sections
  and the new section 9 (with this record) through a migration, which changes each text only
  where it is still exactly as Launchway wrote it, and otherwise prints a manual step. The notes
  in existing projects' READMEs are the projects' own text and are left as they are.

## Consequences

- Easier: the same guidance applies to a kind of workload Launchway has no pattern or generator
  for, and a new pattern no longer needs its own list of checks to be covered.
- Easier: reviews and designs weigh all six pillars, sustainability and performance efficiency
  included, instead of the ones with the most technical facts attached.
- Harder: general questions need translating to the technology at hand, which takes judgement.
  The skill asks for evidence for every answer, and the examples show the translation for the
  patterns that exist.
- The examples must be kept true when the patterns change, like the rest of the documentation.

## Well-Architected pillar favoured

Operational excellence (the guidance stays valid as the workloads change, and every design is
reviewed against the same principles). It gives up no pillar: it changes no default, check or
cost.
