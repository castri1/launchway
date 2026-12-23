/** What create-launchway shows before it creates anything: the answers and the costs. */
import path from "node:path";
import {
  accountCosts,
  COST_SWITCHES_FILE,
  COSTS_AS_OF,
  COSTS_REGION,
  configFromAnswers,
  FREE_ITEMS,
  isProduction,
  type LaunchwayAnswers,
  needsApproval,
  USAGE_COSTS,
} from "@launchway/config";
import { ARROW, wrapWords } from "./ui.ts";

const usd = (amount: number) => `$${Number.isInteger(amount) ? amount : amount.toFixed(2)}`;

/** Rows of cells as lines, each column padded to its widest cell. */
export function table(rows: readonly (readonly string[])[]): string[] {
  const widths = (rows[0] ?? []).map((_, column) =>
    Math.max(...rows.map((cells) => (cells[column] ?? "").length)),
  );
  return rows.map((cells) =>
    cells
      .map((cell, column) => cell.padEnd(widths[column] as number))
      .join("  ")
      .trimEnd(),
  );
}

/** The title of the costs box. */
export const COSTS_TITLE = "What it costs";

/** The width the boxes' lines are wrapped to, so they fit a terminal of 80 columns. */
const WIDTH = 72;

/** The widest label text is wrapped beside; a longer one gets lines of its own. */
const MAX_LABEL = 32;

/**
 * A table's rows as lines of at most `WIDTH`: a row that fits stays as `table` pads it; a longer
 * one continues on the next line, indented under its second column, never splitting a cell
 * (such as "needs approval to deploy").
 */
export function fittedTable(rows: readonly (readonly string[])[]): string[] {
  const widths = (rows[0] ?? []).map((_, column) =>
    Math.max(...rows.map((cells) => (cells[column] ?? "").length)),
  );
  const offsets = widths.map((_, column) =>
    widths.slice(0, column).reduce((sum, w) => sum + w + 2, 0),
  );
  const padded = table(rows);
  return rows.flatMap((cells, row) => {
    const whole = padded[row] as string;
    if (whole.length <= WIDTH) return [whole];
    const lines: string[] = [];
    let line = "";
    cells.forEach((cell, column) => {
      if (cell === "") return;
      if (line === "") {
        line = cell;
        return;
      }
      // On the row's first line the cells stay in their columns; after that they follow on.
      const start = lines.length === 0 ? (offsets[column] as number) : 0;
      const placed = line.length + 2 <= start ? `${line.padEnd(start)}${cell}` : `${line}  ${cell}`;
      if (placed.length <= WIDTH) {
        line = placed;
        return;
      }
      lines.push(line);
      const indent = Math.max(2, Math.min(offsets[1] ?? 2, WIDTH - cell.length));
      line = `${" ".repeat(indent)}${cell}`;
    });
    lines.push(line);
    return lines;
  });
}

/** `label` and the words of `text` wrapped beside it: `label  text…` / `       …text`. */
function labelled(label: string, text: string, labelWidth: number): string[] {
  return wrapWords(text, WIDTH - labelWidth - 2).map(
    (line, i) => `${(i === 0 ? label : "").padEnd(labelWidth)}  ${line}`,
  );
}

/**
 * The per-account costs: fixed (everything paid is off: $0) and what is billed by use. The
 * estimate and pricing page of each item only with `verbose`.
 */
export function costLines(answers: LaunchwayAnswers, verbose = false): string[] {
  const costs = accountCosts(configFromAnswers(answers));
  const total = costs.reduce((sum, account) => sum + account.fixedMonthlyUsd, 0);
  // Accounts billed for the same things share a line (the environments, usually).
  const usage = new Map<string, string[]>();
  for (const account of costs) {
    const items = account.usage.map((item) => item.label).join(", ");
    usage.set(items, [...(usage.get(items) ?? []), account.name]);
  }
  const width = Math.max(...[...usage.values()].map((names) => names.join(", ").length));
  return [
    ...(total === 0
      ? wrapWords(
          "Fixed: $0 a month in every account. Nothing with a fixed monthly cost is turned on.",
          WIDTH,
        )
      : [
          `Fixed: about ${usd(total)} a month in all.`,
          ...table([
            ["Account", "Fixed a month"],
            ...costs.map((account) => [
              account.name,
              `${usd(account.fixedMonthlyUsd)}${account.fixedHasUnknown ? " + usage" : ""}`,
            ]),
          ]).map((line) => `  ${line}`),
        ]),
    "",
    "Billed only by use (nothing while nothing runs):",
    // Beside their accounts when the names are short; else the names, then the items under them.
    ...[...usage].flatMap(([items, names]) =>
      (width <= MAX_LABEL
        ? labelled(names.join(", "), items, width)
        : [
            ...wrapWords(names.join(", "), WIDTH - 2),
            ...wrapWords(items, WIDTH - 6).map((line) => `    ${line}`),
          ]
      ).map((line) => `  ${line}`),
    ),
    ...(verbose
      ? USAGE_COSTS.flatMap((item) =>
          wrapWords(`- ${item.label}: ${item.estimate}. ${item.source}`, WIDTH - 4).map(
            (line, i) => `${i === 0 ? "  " : "    "}${line}`,
          ),
        )
      : []),
    "",
    ...wrapWords(`Free and always on: ${FREE_ITEMS.join("; ")}.`, WIDTH),
    "",
    ...wrapWords(
      `Paid features (NAT, WAF, CloudTrail, GuardDuty, Security Hub, Inspector, DNS hosted zones, customer-managed KMS keys, event retention past 1 day) are switches in ${COST_SWITCHES_FILE}. Turning one on is a pull request that the platform owners must approve (CODEOWNERS).`,
      WIDTH,
    ),
    "",
    ...wrapWords(
      `Estimates for ${COSTS_REGION}, checked ${COSTS_AS_OF}; they change.${
        answers.region === COSTS_REGION
          ? ""
          : ` The prices are ${COSTS_REGION}'s: in ${answers.region}, the region you chose, they differ.`
      }${verbose ? "" : " --verbose shows the estimate of each item."}`,
      WIDTH,
    ),
  ];
}

/** The config file of a new repository: accounts, emails, budgets and the cost switches. */
export const CONFIG_FILE = "platform/config/environments.ts";

/** `target` as the person would type it from `cwd`: `./acme-platform`, or the full path. */
export function shownPath(target: string, cwd: string): string {
  const relative = path.relative(cwd, target);
  return relative === "" || relative.startsWith("..") || path.isAbsolute(relative)
    ? target
    : `.${path.sep}${relative}`;
}

/** The title of the summary box. */
export const SUMMARY_TITLE = "Summary";

/**
 * Every answer, to read before confirming: the repository, then each account in deployment order
 * with its profile, ID, budget and (when they differ) where its alerts go. Production and the
 * approvals are read from the config the answers become (`configFromAnswers`), which is what
 * the repository gets.
 */
export function summaryLines(
  answers: LaunchwayAnswers,
  profiles: Readonly<Record<string, string>>,
  target: string,
  cwd: string,
  options: { readonly productionDefaulted?: boolean | undefined } = {},
): string[] {
  const config = configFromAnswers(answers);
  const ids = answers.github.ids;
  const accounts = [
    { name: "devops", given: answers.devops.account, config: config.devops, approval: false },
    ...answers.environments.map((env, i) => ({
      name: env.name,
      given: env.account,
      config: config.environments[i] as (typeof config.environments)[number],
      approval: needsApproval(
        config.environments[i] as (typeof config.environments)[number],
        config.environments,
      ),
    })),
  ];
  const emails = [...new Set(accounts.map((account) => account.config.alertEmail))];
  const oneEmail = emails.length === 1;
  const later = accounts.filter((account) => account.given === undefined);
  const rows: [string, string][] = [
    ["Repository", `${answers.name}, in ${shownPath(target, cwd)}`],
    ["Environments", config.environments.map((env) => env.name).join(` ${ARROW} `)],
    [
      "Production",
      `${config.environments
        .filter((env) => isProduction(env, config.environments))
        .map((env) => env.name)
        .join(", ")}${
        options.productionDefaulted === true
          ? " (the last environment; --production chooses another)"
          : ""
      }`,
    ],
    ["Region", answers.region],
    [
      "GitHub",
      `${answers.github.owner}/${answers.github.repo}${
        ids === undefined ? "" : ` (owner ID ${ids.owner}, repository ID ${ids.repo})`
      }`,
    ],
    ["Platform owners", answers.codeowners.join(" ")],
    ["Alerts to", oneEmail ? (emails[0] as string) : "a different address per account (below)"],
    ["Example", answers.example === true ? "yes, the orders domain" : "no"],
  ];
  // Each answer beside its label, wrapped under it when long (many or long environment names).
  const labelWidth = Math.max(...rows.map(([label]) => label.length));
  return [
    ...rows.flatMap(([label, value]) => labelled(label, value, labelWidth)),
    "",
    "Accounts, in deployment order:",
    ...fittedTable([
      ["Account", "Profile", "Account ID", "Budget", ...(oneEmail ? [] : ["Alerts to"]), ""],
      ...accounts.map((account) => [
        account.name,
        profiles[account.name] ?? "-",
        account.given === undefined ? "later" : account.config.account,
        `${usd(account.config.budget.monthlyUsd)}/month`,
        ...(oneEmail ? [] : [account.config.alertEmail]),
        account.approval ? "needs approval to deploy" : "",
      ]),
    ]),
    ...(later.length === 0
      ? []
      : [
          "",
          ...wrapWords(
            `later: a placeholder ID stands in (${later
              .map((account) => `${account.name} ${account.config.account}`)
              .join(", ")}) until you fill in the real one in ${CONFIG_FILE}.`,
            WIDTH,
          ),
        ]),
  ];
}
