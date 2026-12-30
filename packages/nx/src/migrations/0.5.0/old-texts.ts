/**
 * The Well-Architected texts as Launchway wrote them from 0.1.0 to 0.4.0 (they did not change in
 * between), which the 0.5.0 migration replaces only where a repository still has them exactly.
 */

/** AGENTS.md: the bullet under "How we build here". */
export const OLD_AGENTS_BULLET = `- **Consider the Well-Architected pillars when designing** a change: operational excellence,
  security, reliability, performance efficiency, cost optimization, sustainability. Say which
  one a trade-off favours (design.md section 9, "Well-Architected by default").
`;

/** .claude/skills/well-architected/SKILL.md: the description line of the front matter. */
export const OLD_SKILL_DESCRIPTION = `description: Reviews a Launchway project or a pending change against the six AWS Well-Architected pillars the way this repository does it - pattern secure defaults, cdk-nag results and suppressions, the knowledge catalog, the cost rules and each project's "Well-Architected notes". Use for "/well-architected <project>", before a project's first prod release, when a project's architecture changes, or when asked to check a change for security, reliability or cost concerns.
`;

/** .claude/skills/well-architected/SKILL.md: the start of the evidence row for the patterns. */
export const OLD_SKILL_PATTERNS_ROW = `| \`node_modules/@launchway/cdk-patterns/src/\` | The secure defaults themselves: `;

/** .claude/skills/well-architected/SKILL.md: section 4, up to section 5. */
export const OLD_SKILL_SECTION_4 = `## 4. What to check, per pillar

- **Operational excellence:** deployed only by pipelines; every async path has a DLQ alarm, and
  alarms have someone to notify; APIs and functions have error alarms or a stated reason not to;
  JSON logs with limited retention; tests cover the handlers and the stack.
- **Security:** every route \`AWS_IAM\` (or public with a written reason); request bodies
  validated; CORS only \`allowedOrigins\`; permissions only from \`grant…\` (look for hand-written
  \`PolicyStatement\`s and \`*\` resources); data encrypted; no secrets outside Secrets Manager; no
  personal data in logs; every suppression's reason is specific and still true.
- **Reliability:** retries and a DLQ on every async hop; consumers idempotent (events can arrive
  twice); no dual write without an outbox (store, then publish); prod tables have deletion
  protection and PITR; timeouts consistent (queue visibility ≥ 6 × function timeout; an API handler's timeout below
  API Gateway's 29-second integration timeout); changes
  safe in any deploy order (design.md section 6).
- **Performance efficiency:** ARM64; memory and timeout sized to the work; DynamoDB access by
  key (no \`Scan\` on hot paths); batch sizes; VPC only when needed.
- **Cost optimization:** on-demand billing; nothing with a fixed monthly cost added without
  explicit human approval (state the cost and say the switch lives in
  \`platform/config/environments.ts\`, approved by the platform owners through \`CODEOWNERS\`);
  alarms count ($0.10 a month each after the first 10); log retention; no NAT dependency.
- **Sustainability:** ARM, scale to zero, limited retention, nothing idle or over-provisioned.

`;

/** docs/launchway/design.md: row 13 of the decisions table (section 2). */
export const OLD_DESIGN_ROW_13 = `| 13 | Every repository comes with the **AWS plugin for agents** turned on, and follows the **Well-Architected Framework** through pattern defaults, \`cdk-nag\` checks and on-demand reviews (section 9). |
`;

/** docs/launchway/design.md: the subsection "Well-Architected by default" (section 9). */
export const OLD_DESIGN_SECTION = `### Well-Architected by default

Repositories created with Launchway promote the six pillars of the AWS Well-Architected Framework at four levels, from automatic to on demand.

**1. Defaults in the patterns.** A project that uses the patterns starts out compliant.

| Pillar | Built in |
|---|---|
| Operational excellence | Everything as code and deployed by pipelines, alarms in every pattern that notify the account's alerts topic, structured logs; tracing is available but off by default because it costs per trace |
| Security | Least-privilege permissions from \`grant…\` methods, encryption by default, no public buckets, an isolated devops account, a separate database user per project |
| Reliability | Three Availability Zones, retries and dead-letter queues, migrations that don't break running code, feature flags for rollback without a code redeploy |
| Performance efficiency | Serverless by default, ARM Lambdas, CloudFront caching |
| Cost optimization | NAT off by default, staging databases that pause themselves, cost tags per domain and project, budget alerts |
| Sustainability | ARM processors, scaling to zero, limited log retention, S3 lifecycle rules |

**2. Checks on every build.** \`cdk-nag\` runs its AWS Solutions rules on every project's generated CloudFormation, and a violation fails the build. Ignoring a rule needs a written reason in the code, so the exception shows up in the pull request.

**3. Guidance when designing.**
- Each project's README, created by the generator, has a short "Well-Architected notes" section with the questions that matter for its type: API, worker, frontend or database.
- Decision records name the pillar a trade-off favors. For example, NAT off favors cost over internet access from private subnets.
- \`AGENTS.md\` asks agents to consider the pillars when they design a change.

**4. Reviews on demand.** A repository skill, \`/well-architected <project>\`, uses the plugin's Well-Architected review skill. It reviews the project's code and CloudFormation and writes a report with prioritized fixes. It's run before a project's first prod release and whenever its architecture changes.

Later, each domain could also be registered as a workload in the AWS Well-Architected Tool for formal reviews.

`;
