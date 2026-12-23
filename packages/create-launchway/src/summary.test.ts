import path from "node:path";
import type { LaunchwayAnswers } from "@launchway/config";
import { describe, expect, it } from "vitest";
import { dryRunFiles, dryRunLines, planCreate } from "./create.ts";
import { costLines, shownPath, summaryLines, table } from "./summary.ts";
import { ARROW, wrapWords } from "./ui.ts";
import { NX_VERSION } from "./versions.ts";

const CWD = path.join(path.sep, "work");
const TARGET = path.join(CWD, "acme-platform");

const ANSWERS: LaunchwayAnswers = {
  name: "acme-platform",
  region: "eu-west-1",
  github: { owner: "acme", repo: "acme-platform" },
  devops: { account: "123456789012", alertEmail: "aws-alerts@example.net", budgetUsd: 20 },
  environments: [
    {
      name: "staging",
      account: "234567890123",
      alertEmail: "aws-alerts@example.net",
      budgetUsd: 50,
    },
    { name: "prod", alertEmail: "aws-alerts@example.net", budgetUsd: 50 },
  ],
  codeowners: ["@acme/platform"],
  example: false,
};
const PROFILES = { devops: "acme-devops", staging: "acme-staging" };

describe("summaryLines", () => {
  it("shows every answer, and each account with its profile, ID and budget", () => {
    expect(summaryLines(ANSWERS, PROFILES, TARGET, CWD)).toEqual([
      `Repository       acme-platform, in .${path.sep}acme-platform`,
      `Environments     staging ${ARROW} prod`,
      "Production       prod",
      "Region           eu-west-1",
      "GitHub           acme/acme-platform",
      "Platform owners  @acme/platform",
      "Alerts to        aws-alerts@example.net",
      "Example          no",
      "",
      "Accounts, in deployment order:",
      "Account  Profile       Account ID    Budget",
      "devops   acme-devops   123456789012  $20/month",
      "staging  acme-staging  234567890123  $50/month",
      "prod     -             later         $50/month  needs approval to deploy",
      "",
      "later: a placeholder ID stands in (prod 333333333333) until you fill in",
      "the real one in platform/config/environments.ts.",
    ]);
  });

  it("shows each account's alert address when they differ, and the GitHub IDs when known", () => {
    const answers: LaunchwayAnswers = {
      ...ANSWERS,
      github: { owner: "acme", repo: "acme-platform", ids: { owner: 101, repo: 202 } },
      environments: [
        { name: "prod", account: "345678901234", alertEmail: "prod@example.net", budgetUsd: 80 },
      ],
      example: true,
    };
    const lines = summaryLines(answers, {}, TARGET, CWD);
    expect(lines).toContain(
      "GitHub           acme/acme-platform (owner ID 101, repository ID 202)",
    );
    expect(lines).toContain("Alerts to        a different address per account (below)");
    expect(lines).toContain("Example          yes, the orders domain");
    expect(lines).toContain("devops   -        123456789012  $20/month  aws-alerts@example.net");
    // A single environment is production, so it needs approval too. The row is too wide for
    // the box, so it goes on under its second column, with the marker whole.
    const prod = lines.indexOf("prod     -        345678901234  $80/month  prod@example.net");
    expect(lines[prod + 1]).toBe("         needs approval to deploy");
    expect(lines.join("\n")).not.toContain("later");
  });

  it("marks every environment that needs approval, production wherever it is in the list", () => {
    const env = (name: string, i: number) => ({
      name,
      account: `20000000000${i}`,
      alertEmail: "aws-alerts@example.net",
    });
    const answers: LaunchwayAnswers = {
      ...ANSWERS,
      environments: [
        env("dev", 1),
        { ...env("qa", 2), approvalBefore: true },
        env("staging", 3),
        { ...env("prod", 4), production: true },
        env("dr", 5),
      ],
    };
    const lines = summaryLines(answers, {}, TARGET, CWD);
    expect(lines).toContain(
      `Environments     dev ${ARROW} qa ${ARROW} staging ${ARROW} prod ${ARROW} dr`,
    );
    expect(lines).toContain("Production       prod");
    expect(lines.slice(lines.indexOf("Accounts, in deployment order:") + 1)).toEqual([
      "Account  Profile  Account ID    Budget",
      "devops   -        123456789012  $20/month",
      "dev      -        200000000001  $50/month",
      "qa       -        200000000002  $50/month  needs approval to deploy",
      "staging  -        200000000003  $50/month",
      "prod     -        200000000004  $50/month  needs approval to deploy",
      "dr       -        200000000005  $50/month",
    ]);
  });

  it("reads production from the config the answers become, and says when it is the default", () => {
    const answers: LaunchwayAnswers = {
      ...ANSWERS,
      environments: [
        { name: "staging", account: "200000000003", alertEmail: "aws-alerts@example.net" },
        { name: "live", account: "200000000004", alertEmail: "aws-alerts@example.net" },
      ],
    };
    // No production in the answers and no environment named prod: the last one is.
    const lines = summaryLines(answers, {}, TARGET, CWD, { productionDefaulted: true });
    const at = lines.findIndex((line) => line.startsWith("Production "));
    expect(lines.slice(at, at + 2)).toEqual([
      "Production       live (the last environment; --production chooses",
      "                 another)",
    ]);
    expect(lines).toContain("live     -        200000000004  $50/month  needs approval to deploy");
    expect(lines).toContain("staging  -        200000000003  $50/month");
  });

  it("wraps long answers under their label", () => {
    const names = ["a", "b", "c", "d", "e", "f", "g", "h"].map((letter) => letter.repeat(20));
    const answers: LaunchwayAnswers = {
      ...ANSWERS,
      environments: names.map((name, i) => ({
        name,
        account: `20000000000${i}`,
        alertEmail: "aws-alerts@example.net",
      })),
    };
    const lines = summaryLines(answers, {}, TARGET, CWD);
    const start = lines.findIndex((line) => line.startsWith("Environments "));
    expect(lines[start + 1]).toMatch(/^ {17}\S/);
    for (const line of lines.slice(0, lines.indexOf("")))
      expect(line.length).toBeLessThanOrEqual(72);
  });
});

describe("costLines", () => {
  it("says nothing fixed is on, and groups the accounts billed for the same things", () => {
    const lines = costLines(ANSWERS);
    expect(lines.slice(0, 2)).toEqual([
      "Fixed: $0 a month in every account. Nothing with a fixed monthly cost is",
      "turned on.",
    ]);
    expect(lines.find((line) => line.startsWith("  devops "))).toMatch(/CodePipeline/);
    expect(lines.find((line) => line.startsWith("  staging, prod "))).toMatch(/Lambda/);
    const text = lines.join(" ").replace(/\s+/g, " ");
    expect(text).toContain(
      "The prices are us-east-1's: in eu-west-1, the region you chose, they differ.",
    );
    expect(text).toContain("--verbose shows the estimate of each item.");
    expect(text).not.toContain("https://");
    // Wrapped to fit a terminal of 80 columns, inside the box.
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(74);
  });

  it("adds each item's estimate and pricing page with --verbose", () => {
    const text = costLines({ ...ANSWERS, region: "us-east-1" }, true).join(" ");
    expect(text).toContain("https://aws.amazon.com/codepipeline/pricing/");
    expect(text).not.toContain("--verbose");
    expect(text).not.toContain("The prices are us-east-1's");
  });
});

describe("dryRunLines", () => {
  const plan = planCreate(ANSWERS, PROFILES, TARGET, "1.2.3");

  it("lists what would be created and every command, in order, without the files", () => {
    expect(dryRunLines(plan, {}, CWD)).toEqual([
      "Dry run: nothing was written.",
      `In .${path.sep}acme-platform, create-launchway would:`,
      "  1. create the folder and its git repository:",
      "       git init -b main",
      "  2. write package.json and pnpm-workspace.yaml",
      "  3. install Nx and @launchway/nx:",
      `       pnpm add -D nx@${NX_VERSION} @launchway/nx@1.2.3`,
      "  4. run the @launchway/nx preset, which writes the whole repository,",
      "     installs, locks and formats (its answers go to a temporary file):",
      "       pnpm exec nx g @launchway/nx:preset \\",
      "         --answers=<temporary>/answers.json --no-interactive",
      `  5. save the chosen AWS profiles in ${path.join(".launchway", "profiles.local.json")}`,
      "     (git ignores it)",
      "  6. make the first commit on main, if git knows who you are:",
      "       git add -A",
      '       git commit -m "Initial commit from create-launchway 1.2.3"',
    ]);
  });

  it("fits every line in a box on an 80-column terminal", () => {
    for (const line of dryRunLines(plan, { npm_config_registry: "http://localhost:4873/" }, CWD)) {
      expect(line.length).toBeLessThanOrEqual(74);
    }
  });

  it("names the registry, and says when no profile is saved", () => {
    const lines = dryRunLines(
      planCreate(ANSWERS, {}, TARGET, "1.2.3"),
      { npm_config_registry: "http://localhost:4873/" },
      CWD,
    );
    expect(lines).toContain("  3. install Nx and @launchway/nx (from http://localhost:4873/):");
    expect(lines).toContain(
      "  5. save no AWS profiles (none was chosen for an account with an ID)",
    );
  });

  it("shows the files and the preset's answers only in dryRunFiles (--verbose)", () => {
    const files = dryRunFiles(plan, CWD);
    expect(files).toContain(`.${path.sep}${path.join("acme-platform", "package.json")}:`);
    expect(files).toContain(
      `.${path.sep}${path.join("acme-platform", ".launchway", "profiles.local.json")}:`,
    );
    expect(files).toContain('      "123456789012": "acme-devops",');
    expect(files).toContain("The answers the preset gets:");
    expect(dryRunLines(plan, {}, CWD).join("\n")).not.toContain("minimumReleaseAge");
  });
});

describe("helpers", () => {
  it("pads table columns and trims the ends", () => {
    expect(
      table([
        ["a", "bb", ""],
        ["ccc", "d", "e"],
      ]),
    ).toEqual(["a    bb", "ccc  d   e"]);
  });

  it("wraps words, keeping a long one whole", () => {
    expect(wrapWords("one two three four", 9)).toEqual(["one two", "three", "four"]);
    expect(wrapWords("averyveryverylongword x", 5)).toEqual(["averyveryverylongword", "x"]);
    expect(wrapWords("a\nb c", 10)).toEqual(["a", "b c"]);
    expect(wrapWords("    indented words here", 14)).toEqual(["    indented", "    words here"]);
    expect(wrapWords("a  b", 10)).toEqual(["a  b"]);
    expect(wrapWords("col1  col2  col3 end", 12)).toEqual(["col1  col2", "col3 end"]);
  });

  it("shows a target inside the current folder as ./name", () => {
    expect(shownPath(TARGET, CWD)).toBe(`.${path.sep}acme-platform`);
    expect(shownPath(path.join(path.sep, "elsewhere", "x"), CWD)).toBe(
      path.join(path.sep, "elsewhere", "x"),
    );
  });
});
