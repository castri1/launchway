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
    expect(lines).toContain("prod     -        345678901234  $80/month  prod@example.net");
    expect(lines.join("\n")).not.toContain("later");
  });
});

describe("costLines", () => {
  it("says nothing fixed is on, and groups the accounts billed for the same things", () => {
    const lines = costLines(ANSWERS);
    expect(lines[0]).toBe(
      "Fixed: $0 a month in every account. Nothing with a fixed monthly cost is turned on.",
    );
    expect(lines.find((line) => line.startsWith("  devops "))).toMatch(/CodePipeline/);
    expect(lines.find((line) => line.startsWith("  staging, prod "))).toMatch(/Lambda/);
    const text = lines.join(" ").replace(/\s+/g, " ");
    expect(text).toContain(
      "The prices are us-east-1's: in eu-west-1, the region you chose, they differ.",
    );
    expect(text).toContain("--verbose shows the estimate of each item.");
    expect(text).not.toContain("https://");
    // Wrapped to fit a terminal of 80 columns, inside the box.
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(84);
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
