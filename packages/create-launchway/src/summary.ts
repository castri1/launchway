/** What create-launchway prints before it creates anything: the costs and the answers. */
import {
  accountCosts,
  COST_SWITCHES_FILE,
  COSTS_AS_OF,
  COSTS_REGION,
  configFromAnswers,
  FREE_ITEMS,
  type LaunchwayAnswers,
  USAGE_COSTS,
} from "@launchway/config";

const usd = (amount: number) => `$${Number.isInteger(amount) ? amount : amount.toFixed(2)}`;

/** The per-account cost summary: fixed (everything paid is off: $0) and what is billed by use. */
export function costLines(answers: LaunchwayAnswers): string[] {
  const costs = accountCosts(configFromAnswers(answers));
  const width = Math.max(...costs.map((c) => c.name.length));
  const lines = [
    `What it costs (estimates for ${COSTS_REGION}, checked ${COSTS_AS_OF}; they change):`,
    ...(answers.region === COSTS_REGION
      ? []
      : [
          `  The prices are ${COSTS_REGION}'s: in ${answers.region}, the region you chose, they differ.`,
        ]),
    "",
    `  ${"Account".padEnd(width)}  Fixed a month  Billed only by use`,
  ];
  for (const account of costs) {
    const fixed = `${usd(account.fixedMonthlyUsd)}${account.fixedHasUnknown ? " + usage" : ""}`;
    lines.push(
      `  ${account.name.padEnd(width)}  ${fixed.padEnd(13)}  ${account.usage.map((item) => item.label).join(", ")}`,
    );
  }
  const total = costs.reduce((sum, account) => sum + account.fixedMonthlyUsd, 0);
  lines.push(
    "",
    total === 0
      ? "  Fixed: $0 a month in every account. Nothing with a fixed monthly cost is turned on."
      : `  Fixed: about ${usd(total)} a month in all.`,
    "  Billed by use (nothing while nothing runs):",
    ...USAGE_COSTS.map((item) => `    - ${item.label}: ${item.estimate}. ${item.source}`),
    `  Free and always on: ${FREE_ITEMS.join("; ")}.`,
    "",
    `  Paid features (NAT, WAF, CloudTrail, GuardDuty, Security Hub, Inspector, DNS hosted zones,`,
    `  customer-managed KMS keys, event retention past 1 day) are switches in ${COST_SWITCHES_FILE}.`,
    "  Turning one on is a pull request that the platform owners must approve (CODEOWNERS).",
  );
  return lines;
}

/** Every answer, as a table to confirm. */
export function summaryLines(
  answers: LaunchwayAnswers,
  profiles: Readonly<Record<string, string>>,
  target: string,
): string[] {
  const config = configFromAnswers(answers);
  const ids = answers.github.ids;
  const rows = [
    { name: "devops", given: answers.devops.account, config: config.devops, approval: false },
    ...answers.environments.map((env, i) => ({
      name: env.name,
      given: env.account,
      config: config.environments[i] as (typeof config.environments)[number],
      approval: config.environments[i]?.approvalBefore === true,
    })),
  ];
  const table = [
    ["Account", "ID", "Profile", "Alerts to", "Budget", ""],
    ...rows.map((row) => [
      row.name,
      row.given === undefined ? `later (${row.config.account} until then)` : row.config.account,
      profiles[row.name] ?? "-",
      row.config.alertEmail,
      `${usd(row.config.budget.monthlyUsd)}/month`,
      row.approval ? "approval before it" : "",
    ]),
  ];
  const widths = (table[0] as string[]).map((_, column) =>
    Math.max(...table.map((cells) => (cells[column] as string).length)),
  );
  return [
    "Summary:",
    `  Repository   ${answers.name}, in ${target}`,
    `  Region       ${answers.region}`,
    `  GitHub       ${answers.github.owner}/${answers.github.repo}${
      ids === undefined
        ? " (numeric IDs not known)"
        : ` (owner ID ${ids.owner}, repository ID ${ids.repo})`
    }`,
    `  Code owners  ${answers.codeowners.join(" ")}`,
    `  Example      ${answers.example === true ? "yes, the orders domain" : "no"}`,
    "  Accounts, in deployment order:",
    ...table.map((cells) =>
      `    ${cells.map((cell, column) => cell.padEnd(widths[column] as number)).join("  ")}`.trimEnd(),
    ),
  ];
}
