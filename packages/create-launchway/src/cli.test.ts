import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { EnvironmentAnswers } from "@launchway/config";
import { EXPIRED, type Reply } from "@launchway/platform-shared/testing";
import { describe, expect, it } from "vitest";
import { USAGE } from "./args.ts";
import type { AnswersFile } from "./collect.ts";
import {
  ALL_FLAGS,
  CTRL_C,
  flat,
  listTree,
  NO_GH,
  type Session,
  session,
  signsInTo,
  tempDir,
} from "./test-helpers.ts";
import { ARROW } from "./ui.ts";
import { NX_VERSION, ownVersion } from "./versions.ts";

/** AWS answers for the fixture's profiles, and no gh. */
function aws(overrides: Record<string, Reply> = {}) {
  const accounts: Record<string, string> = {
    "acme-devops": "123456789012",
    "acme-staging": "234567890123",
    "prod-admin": "345678901234",
    legacy: "456789012345",
  };
  return (line: string): Reply => {
    const profile = /--profile (\S+)/.exec(line)?.[1];
    if (line.startsWith("aws sts get-caller-identity") && profile !== undefined) {
      return overrides[profile] ?? signsInTo(accounts[profile] ?? "000000000000");
    }
    if (line.startsWith("gh ")) return overrides.gh ?? NO_GH;
    return undefined;
  };
}

/** The answers JSON of a --print-answers run. */
const printed = (s: Session) => JSON.parse(s.stdout) as AnswersFile;

describe("--help and --version", () => {
  it("prints the usage and the version, and nothing else runs", async () => {
    const help = await session(["--help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).toBe(`${USAGE}\n`);
    expect(help.events).toEqual([]);
    const version = await session(["--version"]);
    expect(version.stdout).toBe(`${ownVersion()}\n`);
  });

  it("rejects an unknown flag with exit code 2", async () => {
    const s = await session(["acme", "--colour"]);
    expect(s.code).toBe(2);
    expect(s.stderr).toMatch(/Unknown option '--colour'.*create-launchway --help/);
  });
});

describe("questions on a terminal", () => {
  it("asks every question, likely profiles first, checks them and confirms before creating", async () => {
    const s = await session([], {
      typed: [
        "acme-platform", // name
        "", // environments: staging → prod
        "", // no other approvals
        "", // devops: the likely match, acme-devops
        "", // staging: the likely match, acme-staging
        "Later", // prod
        "", // region: the devops profile's
        "acme", // GitHub owner
        "", // repository: the name
        "@acme/platform", // instead of the suggested @acme
        "aws-alerts@example.net",
        "", // the same email everywhere
        "", // keep the budgets
        "", // no example
        "n", // don't create
      ],
      reply: aws(),
    });
    expect(s.code).toBe(1);
    expect(s.choices).toEqual([
      {
        message: "Environments, in deployment order",
        options: [
          `staging ${ARROW} prod`,
          `dev ${ARROW} qa ${ARROW} staging ${ARROW} prod`,
          `dev ${ARROW} qa ${ARROW} staging ${ARROW} sandbox ${ARROW} prod`,
          "Another list (up to 8, in deployment order)",
        ],
      },
      {
        message:
          "Which other environments also need your approval?\nNone is the default: they deploy as soon as the environment before them has passed.",
        options: ["staging"],
      },
      {
        message: "AWS account for devops (it runs the pipelines)",
        options: [
          "acme-devops   123456789012 (likely match)",
          "acme-staging  234567890123",
          "prod-admin    345678901234",
          "legacy        account ID unknown until sign-in",
          "Enter an account ID (for an account without a profile here)",
          "Later (a placeholder ID until you fill it in)",
        ],
      },
      {
        message: "AWS account for staging",
        // acme-devops is devops's now.
        options: [
          "acme-staging  234567890123 (likely match)",
          "prod-admin    345678901234",
          "legacy        account ID unknown until sign-in",
          "Enter an account ID (for an account without a profile here)",
          "Later (a placeholder ID until you fill it in)",
        ],
      },
      {
        message: "AWS account for prod",
        options: [
          "prod-admin  345678901234 (likely match)",
          "legacy      account ID unknown until sign-in",
          "Enter an account ID (for an account without a profile here)",
          "Later (a placeholder ID until you fill it in)",
        ],
      },
    ]);
    for (const line of [
      "┌  create-launchway ",
      "Repository name (also the folder it creates) > acme-platform",
      "prod always needs your approval before it deploys.",
      "Pick the AWS account of devops and of each environment from the 4 profiles",
      "AWS region for every account > ",
      `Signed in: acme-devops ${ARROW} 123456789012, acme-staging ${ARROW} 234567890123`,
      "GitHub CLI (gh) not found, so acme/acme-platform wasn't checked.",
      "GitHub repository name > ",
      "Platform owners (GitHub users or teams, separated by spaces)",
      "Send the alerts of every account (devops, staging, prod) to aws-alerts@example.net? > ",
      "Keep these monthly budgets? devops $20, staging $50, prod $50",
      "Add the orders example?",
      "Summary",
      "│  prod     -             later         $50/month  needs approval to deploy",
      "Fixed: $0 a month in every account.",
      `Create acme-platform in .${path.sep}acme-platform? > n`,
      "└  Stopped. Nothing was created.",
    ]) {
      expect(s.stdout).toContain(line);
    }
    expect(s.events).toEqual([
      "aws sts get-caller-identity --profile acme-devops --output json",
      "aws sts get-caller-identity --profile acme-staging --output json",
      "gh --version",
    ]);
    expect(listTree(s.cwd)).toEqual([]);
  });

  it("takes another environment list, typed account IDs and per-account answers, asking again after a wrong one", async () => {
    const s = await session(["acme-platform", "--print-answers"], {
      typed: [
        "Another", // another list
        "Dev, prod", // wrong: uppercase
        "dev,qa,prod",
        "qa", // qa needs approval too
        "legacy", // devops: legacy, account found at the sign-in check
        "Enter", // dev: type an ID
        "12345", // wrong: not 12 digits
        "567890123456",
        "Later", // qa: allowed (second environment)
        "Later", // prod: third environment, not an option
        "prod-admin",
        "", // region: legacy's, us-east-2
        "acme",
        "platform",
        "@acme", // a user handle
        "not-an-email",
        "devops@example.net",
        "n", // not the same everywhere
        "", // devops: the default
        "", // dev: the default
        "qa@example.net",
        "", // prod: the default
        "n", // change the budgets
        "30", // devops
        "", // dev
        "abc", // qa: wrong
        "75",
        "", // prod
        "y", // the example
      ],
      reply: aws(),
    });
    expect(s.stderr).toContain('"Dev" can\'t be an environment name');
    expect(s.stderr).toContain("An account ID has 12 digits.");
    expect(s.stderr).toContain(`"Later" doesn't name one option of: prod-admin`);
    expect(s.stderr).toContain('"not-an-email" is not an email address.');
    expect(s.stderr).toContain("Type a positive number of US dollars.");
    // devops is no likely match for dev; only the first two environments may be left for later.
    const dev = s.choices.find((c) => c.message === "AWS account for dev");
    expect(dev?.options.join("\n")).not.toContain("likely match");
    const prod = s.choices.find((c) => c.message === "AWS account for prod");
    expect(prod?.options.at(-1)).toMatch(/^Enter an account ID/);
    expect(s.code).toBe(0);
    expect(printed(s)).toEqual({
      name: "acme-platform",
      region: "us-east-2",
      github: { owner: "acme", repo: "platform" },
      devops: { account: "456789012345", alertEmail: "devops@example.net", budgetUsd: 30 },
      environments: [
        { name: "dev", account: "567890123456", alertEmail: "devops@example.net", budgetUsd: 50 },
        {
          name: "qa",
          approvalBefore: true,
          alertEmail: "qa@example.net",
          budgetUsd: 75,
        },
        {
          name: "prod",
          production: true,
          account: "345678901234",
          alertEmail: "devops@example.net",
          budgetUsd: 50,
        },
      ],
      codeowners: ["@acme"],
      example: true,
      profiles: { devops: "legacy", prod: "prod-admin" },
    });
  });

  it("warns once about an expired sign-in, and asks for the account when going on without it", async () => {
    const s = await session(["acme-platform", "--print-answers", "--environments", "prod"], {
      typed: [
        "legacy", // devops
        "Later", // prod
        "", // region
        "Continue", // without checking
        "456789012345", // the account of legacy
        "acme",
        "",
        "@acme", // gh isn't installed: no owner is suggested
        "a@example.net",
        "",
        "",
        "",
      ],
      reply: aws({ legacy: EXPIRED }),
    });
    expect(s.stderr).toContain("▲  The AWS sign-in has expired for legacy (devops). To sign in");
    expect(s.stderr).toContain("aws sso login --profile legacy");
    // AWS's own message only with --verbose.
    expect(s.stderr).not.toContain("Token has expired and refresh failed");
    expect(s.choices.at(-1)).toEqual({
      message: "What next?",
      options: [
        "Retry the sign-in check (after signing in)",
        "Continue without checking (checked again at account setup)",
      ],
    });
    expect(s.stderr).toContain(
      "Account ID for devops\nProfile legacy didn't sign in, so its account ID is unknown. > 456789012345",
    );
    expect(s.code).toBe(0);
    expect(printed(s).devops.account).toBe("456789012345");
    expect(printed(s).codeowners).toEqual(["@acme"]);
    expect(printed(s).profiles).toEqual({ devops: "legacy" });
  });

  it("checks again after signing in, and shows AWS's message with --verbose", async () => {
    let signedIn = false;
    const s = await session(
      ["acme-platform", "--print-answers", "--verbose", "--environments", "prod"],
      {
        typed: [
          "acme-devops",
          "Later",
          "",
          "Retry",
          "acme",
          "",
          "@acme",
          "a@example.net",
          "",
          "",
          "",
        ],
        reply: (line) => {
          if (line.includes("--profile acme-devops")) {
            if (signedIn) return signsInTo("123456789012");
            signedIn = true;
            return EXPIRED;
          }
          return aws()(line);
        },
      },
    );
    expect(s.code).toBe(0);
    expect(
      s.events.filter((line) =>
        line.startsWith("aws sts get-caller-identity --profile acme-devops"),
      ),
    ).toHaveLength(2);
    expect(flat(s.stderr)).toContain(
      "aws sts get-caller-identity --profile acme-devops: Error when retrieving token from sso: Token has expired and refresh failed",
    );
    expect(s.stderr).toContain(`Signed in: acme-devops ${ARROW} 123456789012`);
    expect(printed(s).devops.account).toBe("123456789012");
  });

  describe("the platform owners", () => {
    const OWNERS = "Platform owners (GitHub users or teams, separated by spaces)";
    /** gh: acme/acme-platform doesn't exist yet, and acme is a `type` (or gh can't tell). */
    const owner =
      (type: "User" | "Organization" | undefined) =>
      (line: string): Reply => {
        if (line === "gh --version") return { stdout: "gh version 2.80.0" };
        if (line === "gh api repos/acme/acme-platform") {
          return { status: 1, stderr: "gh: Not Found (HTTP 404)" };
        }
        if (line === "gh api users/acme") {
          return type === undefined
            ? { status: 1, stderr: "error connecting to api.github.com" }
            : { stdout: JSON.stringify({ login: "acme", type }) };
        }
        return aws()(line);
      };
    const ask = (type: "User" | "Organization" | undefined, typed: string[]) =>
      session(["acme-platform", "--print-answers", ...ALL_FLAGS.slice(1, 7)], {
        // environments, approvals, region, GitHub owner and repository, then the owners, then
        // the rest.
        typed: ["", "", "", "acme", "", ...typed, "a@example.net", "", "", ""],
        reply: owner(type),
      });
    const asked = (s: Session) => s.texts.find((text) => text.message.startsWith(OWNERS));

    it("suggests @<owner> when gh says the owner is a user", async () => {
      const s = await ask("User", [""]);
      expect(asked(s)).toMatchObject({ default: "@acme" });
      expect(s.code).toBe(0);
      expect(printed(s).codeowners).toEqual(["@acme"]);
    });

    it("suggests nothing for an organization, and refuses the bare organization", async () => {
      const s = await ask("Organization", ["", "@acme", "@ACME @jane", "@acme/platform"]);
      expect(asked(s)).toEqual({
        message: expect.stringContaining(OWNERS),
        placeholder: "@acme/platform",
      });
      expect(s.stderr).toContain("Give at least one code owner, such as @acme/platform.");
      expect(s.stderr).toContain(
        "@acme is an organization: CODEOWNERS needs a user or a team, such as @acme/platform. A bare organization owns nothing, so no review would be required.",
      );
      expect(s.stderr).toContain("@ACME is an organization");
      expect(s.code).toBe(0);
      expect(printed(s).codeowners).toEqual(["@acme/platform"]);
    });

    it("suggests nothing when gh can't tell what the owner is", async () => {
      for (const reply of [owner(undefined), aws()]) {
        const s = await session(["acme-platform", "--print-answers", ...ALL_FLAGS.slice(1, 7)], {
          typed: ["", "", "", "acme", "", "", "@acme", "a@example.net", "", "", ""],
          reply,
        });
        expect(asked(s)).toEqual({
          message: expect.stringContaining(OWNERS),
          placeholder: "@acme/platform",
        });
        expect(s.stderr).toContain("Give at least one code owner, such as @acme/platform.");
        expect(s.code).toBe(0);
        // Not known to be an organization: a user handle is taken as typed.
        expect(printed(s).codeowners).toEqual(["@acme"]);
      }
    });

    /** The flags of a run without questions, with `owners` as the code owners. */
    const flagsWith = (owners: string) =>
      ALL_FLAGS.map((flag, i) => (ALL_FLAGS[i - 1] === "--codeowner" ? owners : flag));

    it("refuses an organization alone from --codeowner when gh says it is one (exit 2)", async () => {
      const s = await session([...flagsWith("@acme"), "--print-answers"], {
        reply: owner("Organization"),
      });
      expect(s.code).toBe(2);
      expect(s.stderr).toContain(
        "--codeowner: @acme is an organization: CODEOWNERS needs a user or a team, such as @acme/platform. A bare organization owns nothing, so no review would be required.",
      );
      expect(s.stdout).toBe("");

      const team = await session([...flagsWith("@acme/platform"), "--print-answers"], {
        reply: owner("Organization"),
      });
      expect(team.code).toBe(0);
      expect(printed(team).codeowners).toEqual(["@acme/platform"]);
    });

    it("refuses an organization alone from an answers file the same way", async () => {
      const first = await session([...ALL_FLAGS, "--print-answers"], { reply: aws() });
      const answers = { ...JSON.parse(first.stdout), codeowners: ["@Acme"] };
      const file = path.join(tempDir(), "answers.json");
      writeFileSync(file, JSON.stringify(answers));
      const s = await session(["--answers", file, "--print-answers"], {
        reply: owner("Organization"),
      });
      expect(s.code).toBe(2);
      expect(s.stderr).toContain("--answers: codeowners: @Acme is an organization");
    });

    it("accepts @<owner> from --codeowner when gh says it is a user or can't tell", async () => {
      for (const reply of [owner("User"), owner(undefined), aws()]) {
        const s = await session([...flagsWith("@acme"), "--print-answers"], { reply });
        expect(s.code).toBe(0);
        expect(printed(s).codeowners).toEqual(["@acme"]);
      }
    });
  });

  it("stops with exit code 130 on Ctrl+C, and creates nothing", async () => {
    const s = await session([], { typed: ["acme-platform", CTRL_C] });
    expect(s.code).toBe(130);
    expect(s.stdout).toContain("└  Stopped. Nothing was created.");
    expect(listTree(s.cwd)).toEqual([]);
  });

  it("refuses two accounts that are the same", async () => {
    const s = await session(["acme-platform", "--print-answers"], {
      typed: ["", "", "acme-devops", "Enter", "123456789012", CTRL_C],
      reply: aws(),
    });
    expect(s.stderr).toContain(
      "Account 123456789012 is already devops's; each account must be different.",
    );
    expect(s.code).toBe(130);
  });

  it("refuses a folder that exists and is not empty", async () => {
    const cwd = tempDir();
    mkdirSync(path.join(cwd, "acme-platform"));
    writeFileSync(path.join(cwd, "acme-platform", "README.md"), "mine\n");
    const s = await session(["acme-platform"], { cwd, typed: [] });
    expect(s.code).toBe(1);
    expect(flat(s.stderr)).toContain("acme-platform already exists and is not empty");
    expect(s.stdout).toContain("└  Stopped. Nothing was created.");
  });
});

describe("without a terminal", () => {
  it("lists exactly the flags that are missing, with exit code 2", async () => {
    const s = await session(["acme-platform", "--profile", "staging=acme-staging"], {
      reply: aws(),
    });
    expect(s.code).toBe(2);
    expect(s.stdout).toBe("");
    expect(s.events).toEqual([]);
    expect(s.stderr).toBe(
      [
        "create-launchway: these answers are missing, and there is no terminal to ask them on:",
        "  --devops-profile <profile> or --devops-account <id|later>  the devops account (it holds the pipelines)",
        "  --profile prod=<profile> or --account prod=<id|later>      the prod account",
        "  --github <owner>/<repo>                                    the GitHub repository that will hold the code",
        "  --codeowner <@handle>                                      a platform owner for CODEOWNERS, such as @acme/platform (repeatable)",
        "  --alert-email <email>                                      where every account's alerts go (or --alert-email <account>=<email> for each)",
        "  --yes                                                      create without asking (or --dry-run to only show what it would do)",
        "Add them to the command (or to an --answers file) and run it again. create-launchway --help lists every flag.",
        "",
      ].join("\n"),
    );
  });

  it("names the third environment's account as required, and an account per missing email", async () => {
    const s = await session(
      [
        "acme-platform",
        "--environments",
        "dev,qa,staging,prod",
        "--devops-account",
        "later",
        "--account",
        "dev=later",
        "--account",
        "qa=later",
        "--alert-email",
        "devops=a@example.net",
        "--dry-run",
      ],
      { reply: aws() },
    );
    expect(s.code).toBe(2);
    expect(s.stderr).toContain("--profile staging=<profile> or --account staging=<id>  ");
    expect(s.stderr).toContain("--alert-email dev=<email>");
    expect(s.stderr).toContain("--alert-email prod=<email>");
    expect(s.stderr).not.toContain("--alert-email devops=<email>");
    expect(s.stderr).not.toContain("--yes");
  });

  it("succeeds with flags only (dry run)", async () => {
    const s = await session([...ALL_FLAGS, "--dry-run"], { reply: aws() });
    expect(s.stderr).toBe("");
    expect(s.code).toBe(0);
    expect(s.stdout).toContain("Dry run: nothing was written.");
    expect(s.stdout).toContain(
      "pnpm exec nx g @launchway/nx:preset \\\n           --answers=<temporary>/answers.json --no-interactive",
    );
  });

  it("says which profile is unknown and which ones exist", async () => {
    const s = await session([...ALL_FLAGS, "--profile", "staging=nope", "--dry-run"]);
    expect(s.code).toBe(2);
    expect(s.stderr).toContain("there is no profile nope in");
    expect(s.stderr).toContain("Its profiles: acme-devops, acme-staging, prod-admin, legacy.");
  });

  it("refuses a flag for an account that is not in the list", async () => {
    const s = await session([...ALL_FLAGS, "--budget", "qa=10", "--dry-run"]);
    expect(s.code).toBe(2);
    expect(s.stderr).toContain("--budget qa=…: qa is not an account here (devops, staging, prod).");
  });

  it("reports what validateAnswers finds", async () => {
    const s = await session(
      [...ALL_FLAGS, "--account", "prod=234567890123", "--skip-sign-in-check", "--dry-run"],
      {
        reply: aws(),
      },
    );
    expect(s.code).toBe(2);
    expect(s.stderr).toContain("The answers can't be used:");
    expect(s.stderr).toContain("234567890123");
  });
});

describe("--answers and --print-answers", () => {
  it("prints the answers as JSON on stdout only, and they replay to the same answers", async () => {
    const first = await session([...ALL_FLAGS, "--print-answers"], { reply: aws() });
    expect(first.code).toBe(0);
    const answers = printed(first);
    expect(answers).toEqual({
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
        { name: "prod", production: true, alertEmail: "aws-alerts@example.net", budgetUsd: 50 },
      ],
      codeowners: ["@acme/platform"],
      example: false,
      profiles: { devops: "acme-devops", staging: "acme-staging" },
    });
    expect(first.stderr).toContain(
      `Signed in: acme-devops ${ARROW} 123456789012, acme-staging ${ARROW} 234567890123`,
    );

    const file = path.join(tempDir(), "answers.json");
    writeFileSync(file, first.stdout);
    const replay = await session(["--answers", file, "--print-answers"], { reply: aws() });
    expect(replay.code).toBe(0);
    expect(printed(replay)).toEqual(answers);
  });

  it("lets flags override the file", async () => {
    const file = path.join(tempDir(), "answers.json");
    const answers: AnswersFile = {
      name: "acme-platform",
      region: "eu-west-1",
      github: { owner: "acme", repo: "acme-platform", ids: { owner: 1, repo: 2 } },
      devops: { account: "123456789012", alertEmail: "aws-alerts@example.net" },
      environments: [
        { name: "staging", alertEmail: "aws-alerts@example.net" },
        {
          name: "prod",
          account: "345678901234",
          alertEmail: "aws-alerts@example.net",
          budgetUsd: 80,
        },
      ],
      codeowners: ["@acme/platform"],
    };
    writeFileSync(file, JSON.stringify(answers));
    const s = await session(
      [
        "--answers",
        file,
        "other-name",
        "--region",
        "us-west-2",
        "--account",
        "staging=234567890123",
        "--alert-email",
        "prod=prod@example.net",
        "--codeowner",
        "@acme/ops",
        "--print-answers",
      ],
      { reply: aws() },
    );
    expect(s.stderr).toBe("");
    expect(s.code).toBe(0);
    expect(printed(s)).toEqual({
      name: "other-name",
      region: "us-west-2",
      // IDs from the file are kept: gh isn't asked.
      github: { owner: "acme", repo: "acme-platform", ids: { owner: 1, repo: 2 } },
      devops: { account: "123456789012", alertEmail: "aws-alerts@example.net", budgetUsd: 20 },
      environments: [
        {
          name: "staging",
          account: "234567890123",
          alertEmail: "aws-alerts@example.net",
          budgetUsd: 50,
        },
        {
          name: "prod",
          production: true,
          account: "345678901234",
          alertEmail: "prod@example.net",
          budgetUsd: 80,
        },
      ],
      codeowners: ["@acme/ops"],
      example: false,
    });
    expect(s.events).toEqual([]);
  });

  it("carries production and approvals through --answers and --print-answers unchanged", async () => {
    const file = path.join(tempDir(), "answers.json");
    const env = (name: string, i: number) => ({
      name,
      account: `20000000000${i}`,
      alertEmail: "aws-alerts@example.net",
      budgetUsd: 50,
    });
    const answers: AnswersFile = {
      name: "acme-platform",
      region: "eu-west-1",
      github: { owner: "acme", repo: "acme-platform", ids: { owner: 1, repo: 2 } },
      devops: { account: "123456789012", alertEmail: "aws-alerts@example.net", budgetUsd: 20 },
      environments: [
        env("dev", 1),
        { ...env("qa", 2), approvalBefore: true },
        env("staging", 3),
        { ...env("sandbox", 4) },
        { ...env("live", 5), production: true },
      ],
      codeowners: ["@acme/platform"],
      example: false,
    };
    writeFileSync(file, JSON.stringify(answers));
    const s = await session(["--answers", file, "--print-answers"], { reply: aws() });
    expect(s.stderr).toBe("");
    expect(s.code).toBe(0);
    expect(printed(s)).toEqual(answers);
    // Production on another environment than the last replays the same.
    const live: AnswersFile = {
      ...answers,
      environments: answers.environments.map((e) =>
        e.name === "live"
          ? { ...env("live", 5) }
          : e.name === "sandbox"
            ? { ...e, production: true }
            : e,
      ),
    };
    writeFileSync(file, JSON.stringify(live));
    const again = await session(["--answers", file, "--print-answers"], { reply: aws() });
    expect(again.code).toBe(0);
    expect(printed(again)).toEqual(live);
  });

  it("refuses an answers file whose production or approvals it can't carry (exit 2)", async () => {
    const first = await session([...ALL_FLAGS, "--print-answers"], { reply: aws() });
    const base = JSON.parse(first.stdout) as AnswersFile;
    const file = path.join(tempDir(), "answers.json");
    const refused = async (environments: unknown[], message: string) => {
      writeFileSync(file, JSON.stringify({ ...base, environments }));
      const s = await session(["--answers", file, "--print-answers"], { reply: aws() });
      expect(s.code).toBe(2);
      expect(s.stdout).toBe("");
      expect(s.stderr).toContain(message);
    };
    const [staging, prod] = base.environments as [EnvironmentAnswers, EnvironmentAnswers];
    await refused(
      [staging, { ...prod, production: "yes" }],
      'environments[1] (prod): "production" must be true or false, not "yes".',
    );
    await refused(
      [{ ...staging, approvalBefore: 1 }, prod],
      'environments[0] (staging): "approvalBefore" must be true or false, not 1.',
    );
    await refused(
      [{ ...staging, production: false }, prod],
      'environments[0] (staging): "production" can only be true; leave it out of environments that are not production.',
    );
    // prod is named like production: marking another one instead is refused.
    const { production: _, ...unmarked } = prod;
    await refused(
      [{ ...staging, production: true }, unmarked],
      "--answers: prod is named like production but isn't marked production; choose it with --production prod, or rename it.",
    );
  });

  it("lets --production and --approval replace the file's production marks and approvals", async () => {
    const env = (name: string, i: number) => ({
      name,
      account: `20000000000${i}`,
      alertEmail: "aws-alerts@example.net",
      budgetUsd: 50,
    });
    const answers: AnswersFile = {
      name: "acme-platform",
      region: "eu-west-1",
      github: { owner: "acme", repo: "acme-platform", ids: { owner: 1, repo: 2 } },
      devops: { account: "123456789012", alertEmail: "aws-alerts@example.net", budgetUsd: 20 },
      environments: [
        env("dev", 1),
        { ...env("qa", 2), approvalBefore: true },
        env("staging", 3),
        { ...env("live", 4), production: true },
        env("dr", 5),
      ],
      codeowners: ["@acme/platform"],
      example: false,
    };
    const file = path.join(tempDir(), "answers.json");
    writeFileSync(file, JSON.stringify(answers));
    // "P" for production: true, "A" for approvalBefore: true.
    const marks = (s: Session) =>
      printed(s).environments.map(
        (e) =>
          `${e.name}${e.production === true ? " P" : ""}${e.approvalBefore === true ? " A" : ""}`,
      );
    // --approval staging: qa's approval from the file is gone; production keeps its own.
    const approval = await session(
      ["--answers", file, "--approval", "staging", "--print-answers"],
      { reply: aws() },
    );
    expect(approval.code).toBe(0);
    expect(marks(approval)).toEqual(["dev", "qa", "staging A", "live P", "dr"]);
    // --production dr: live is no longer production; the file's approvals stay.
    const production = await session(["--answers", file, "--production", "dr", "--print-answers"], {
      reply: aws(),
    });
    expect(production.code).toBe(0);
    expect(marks(production)).toEqual(["dev", "qa A", "staging", "live", "dr P"]);
  });

  it("explains a broken answers file", async () => {
    const file = path.join(tempDir(), "answers.json");
    writeFileSync(file, "{ not json");
    const s = await session(["--answers", file]);
    expect(s.code).toBe(2);
    expect(s.stderr).toContain("not valid JSON");
  });
});

describe("the sign-in check", () => {
  it("warns about an expired sign-in and goes on, with AWS's message only with --verbose", async () => {
    const s = await session([...ALL_FLAGS, "--dry-run"], {
      reply: aws({ "acme-staging": EXPIRED }),
    });
    expect(s.code).toBe(0);
    expect(s.stdout).toContain("Warning: The AWS sign-in has expired for acme-staging (staging).");
    expect(s.stdout).toContain("\n  aws sso login --profile acme-staging\n");
    expect(s.stdout).toContain(
      "Continuing: each sign-in is checked again when its account is set up.",
    );
    expect(s.stdout).not.toContain("Token has expired");
    const verbose = await session([...ALL_FLAGS, "--dry-run", "--verbose"], {
      reply: aws({ "acme-staging": EXPIRED }),
    });
    expect(verbose.stdout).toContain(
      "aws sts get-caller-identity --profile acme-staging: Error when retrieving token from sso: Token has expired and refresh failed",
    );
  });

  it("fails when a profile signs in to another account", async () => {
    const s = await session([...ALL_FLAGS, "--dry-run"], {
      reply: aws({ "acme-staging": signsInTo("999999999999") }),
    });
    expect(s.code).toBe(1);
    expect(s.stderr).toContain(
      "Profile acme-staging signs in to account 999999999999, but staging was given account 234567890123.",
    );
  });

  it("calls no AWS with --skip-sign-in-check", async () => {
    const s = await session([...ALL_FLAGS, "--skip-sign-in-check", "--dry-run"], { reply: aws() });
    expect(s.code).toBe(0);
    expect(s.events).toEqual(["gh --version"]);
  });

  it("needs the account of a profile without one when the check is skipped", async () => {
    const flags = ALL_FLAGS.map((flag) => (flag === "acme-devops" ? "legacy" : flag));
    const s = await session([...flags, "--skip-sign-in-check", "--dry-run"], { reply: aws() });
    expect(s.code).toBe(2);
    expect(s.stderr).toContain(
      "--devops-account <id>  the account of profile legacy: it is not in the AWS config file, and the sign-in check was skipped",
    );
    const found = await session([...flags, "--dry-run"], { reply: aws() });
    expect(found.code).toBe(0);
    expect(found.stdout).toMatch(/devops\s+legacy\s+456789012345/);
  });
});

describe("GitHub IDs", () => {
  /** gh answers for an existing acme/acme-platform, with or without the immutable subject. */
  const gh =
    (immutable: boolean) =>
    (line: string): Reply => {
      if (line === "gh --version") return { stdout: "gh version 2.80.0" };
      if (line === "gh api repos/acme/acme-platform") {
        return { stdout: JSON.stringify({ id: 202, owner: { id: 101 } }) };
      }
      if (line === "gh api repos/acme/acme-platform/actions/oidc/customization/sub") {
        return { stdout: JSON.stringify({ use_default: true, use_immutable_subject: immutable }) };
      }
      return aws()(line);
    };

  it("are filled in when the repository's OIDC tokens use the immutable subject", async () => {
    const s = await session([...ALL_FLAGS, "--print-answers"], { reply: gh(true) });
    expect(s.code).toBe(0);
    expect(printed(s).github).toEqual({
      owner: "acme",
      repo: "acme-platform",
      ids: { owner: 101, repo: 202 },
    });
  });

  it("are left out when the repository's OIDC tokens name it", async () => {
    const s = await session([...ALL_FLAGS, "--print-answers"], { reply: gh(false) });
    expect(s.code).toBe(0);
    expect(printed(s).github).toEqual({ owner: "acme", repo: "acme-platform" });
    expect(s.stderr).toContain("Found acme/acme-platform on GitHub.");
    expect(s.stderr).not.toContain("trusts it by name");
    const verbose = await session([...ALL_FLAGS, "--print-answers", "--verbose"], {
      reply: gh(false),
    });
    expect(verbose.stderr).toContain("trusts it by name");
  });

  it("are left out, without failing, when gh is missing or the repository doesn't exist", async () => {
    const missing = await session([...ALL_FLAGS, "--print-answers"], { reply: aws() });
    expect(missing.code).toBe(0);
    expect(printed(missing).github.ids).toBeUndefined();
    expect(missing.stderr).toContain("Warning: GitHub CLI (gh) not found");

    const unknown = await session([...ALL_FLAGS, "--print-answers"], {
      reply: (line) =>
        line === "gh --version"
          ? { stdout: "gh version 2.80.0" }
          : line === "gh api repos/acme/acme-platform"
            ? { status: 1, stderr: "gh: Not Found (HTTP 404)" }
            : line === "gh api users/acme"
              ? { stdout: JSON.stringify({ login: "acme", type: "User" }) }
              : aws()(line),
    });
    expect(unknown.code).toBe(0);
    expect(printed(unknown).github.ids).toBeUndefined();
    expect(unknown.stderr).toContain(
      "acme/acme-platform doesn't exist on GitHub yet; that's fine: pnpm github:setup, in the new repository, creates it",
    );
    expect(unknown.events).toContain("gh api users/acme");
  });

  it("fail the run when GitHub has no such owner", async () => {
    const s = await session([...ALL_FLAGS, "--print-answers"], {
      reply: (line) =>
        line === "gh --version"
          ? { stdout: "gh version 2.80.0" }
          : line.startsWith("gh api")
            ? { status: 1, stderr: "gh: Not Found (HTTP 404)" }
            : aws()(line),
    });
    expect(s.code).toBe(1);
    expect(s.stderr).toContain("GitHub has no user or organization named acme");
    expect(s.stdout).toBe("");
  });

  it("are never looked up for an answers file's invalid owner or repository", async () => {
    for (const github of [
      { owner: "acme; rm -rf ~", repo: "acme-platform" },
      { owner: "-acme", repo: "acme-platform" },
      { owner: "acme", repo: "acme/../../orgs/other" },
      { owner: "acme" },
      "acme/acme-platform",
    ]) {
      const file = path.join(tempDir(), "answers.json");
      writeFileSync(file, JSON.stringify({ name: "acme-platform", github }));
      const s = await session(["--answers", file, "--dry-run"], { reply: aws() });
      expect(s.code).toBe(2);
      expect(s.stderr).toContain("--answers: github: ");
      expect(s.events).toEqual([]);
    }
  });
});

describe("the cost summary", () => {
  it("says the prices are us-east-1's when another region is chosen", async () => {
    const s = await session([...ALL_FLAGS, "--region", "eu-west-1", "--dry-run"], {
      reply: aws(),
    });
    expect(s.code).toBe(0);
    expect(s.stdout.replace(/\s+/g, " ")).toContain(
      "The prices are us-east-1's: in eu-west-1, the region you chose, they differ.",
    );
    const east = await session([...ALL_FLAGS, "--region", "us-east-1", "--dry-run"], {
      reply: aws(),
    });
    expect(east.code).toBe(0);
    expect(east.stdout).toContain("What it costs\n");
    expect(east.stdout).toContain("Estimates for us-east-1, checked ");
    expect(east.stdout).not.toContain("The prices are us-east-1's");
  });
});

describe("--dry-run", () => {
  it("writes nothing: not the folder, not the temporary answers file", async () => {
    const cwd = tempDir();
    const tmp = tempDir();
    const s = await session([...ALL_FLAGS, "--dry-run"], {
      cwd,
      tmp,
      reply: aws(),
      env: { npm_config_registry: "http://localhost:4873/" },
    });
    expect(s.code).toBe(0);
    expect(listTree(cwd)).toEqual([]);
    expect(listTree(tmp)).toEqual([]);
    expect(
      s.events.filter((line) => !line.startsWith("aws sts") && !line.startsWith("gh ")),
    ).toEqual([]);
    for (const line of [
      "Summary\n  Repository       acme-platform, in ",
      "What it would do\n  Dry run: nothing was written.\n",
      "    3. install Nx and @launchway/nx (from http://localhost:4873/):",
      `         pnpm add -D nx@${NX_VERSION} @launchway/nx@${ownVersion()}`,
      "Dry run finished: nothing was written. --verbose also shows the files and the preset's answers.",
    ]) {
      expect(s.stdout).toContain(line);
    }
    // The files and the preset's answers only with --verbose.
    expect(s.stdout).not.toContain("minimumReleaseAgeStrict");
    const verbose = await session([...ALL_FLAGS, "--dry-run", "--verbose"], { reply: aws() });
    expect(verbose.code).toBe(0);
    for (const line of [
      `  .${path.sep}${path.join("acme-platform", "package.json")}:`,
      `  .${path.sep}${path.join("acme-platform", ".launchway", "profiles.local.json")}:`,
      '        "123456789012": "acme-devops",',
      "      minimumReleaseAgeStrict: true",
      "  The answers the preset gets:",
    ]) {
      expect(verbose.stdout).toContain(line);
    }
  });

  it("draws the same summary and plan in clack's frame on a terminal", async () => {
    const s = await session([...ALL_FLAGS, "--dry-run"], {
      typed: ["", "", "", "", ""],
      reply: aws(),
    });
    expect(s.code).toBe(0);
    for (const line of [
      "◇  Summary ",
      "◇  What it costs ",
      "◇  What it would do ",
      "│  Dry run: nothing was written.",
      "└  Dry run finished: nothing was written.",
    ]) {
      expect(s.stdout).toContain(line);
    }
  });
});

describe("production and approvals", () => {
  /** Flags that answer everything for `list`: every account given. */
  const withEnvironments = (list: string, ...extra: string[]) => [
    "acme-platform",
    "--environments",
    list,
    "--devops-account",
    "123456789012",
    ...list.split(",").flatMap((name, i) => ["--account", `${name}=20000000000${i + 1}`]),
    "--github",
    "acme/acme-platform",
    "--codeowner",
    "@acme/platform",
    "--alert-email",
    "aws-alerts@example.net",
    ...extra,
  ];
  const shape = (answers: AnswersFile) =>
    answers.environments.map((env) =>
      [env.name, env.production, env.approvalBefore].filter((v) => v !== undefined),
    );

  it("finds production by its name without asking", async () => {
    const s = await session(
      [...withEnvironments("dev,qa,staging,sandbox,prod"), "--print-answers"],
      {
        reply: aws(),
      },
    );
    expect(s.code).toBe(0);
    expect(shape(printed(s))).toEqual([["dev"], ["qa"], ["staging"], ["sandbox"], ["prod", true]]);
  });

  it("takes --production and --approval, and refuses names that aren't environments (exit 2)", async () => {
    const s = await session(
      [
        ...withEnvironments("staging,prod,dr"),
        "--production",
        "prod",
        "--approval",
        "staging",
        "--approval",
        "prod", // production: always needs approval, so this changes nothing
        "--print-answers",
      ],
      { reply: aws() },
    );
    expect(s.code).toBe(0);
    // Production need not be last: dr deploys after it, with no approval of its own.
    expect(shape(printed(s))).toEqual([["staging", true], ["prod", true], ["dr"]]);
    const dryRun = await session(
      [...withEnvironments("staging,prod,dr"), "--production", "prod", "--dry-run"],
      { reply: aws() },
    );
    expect(dryRun.code).toBe(0);
    expect(dryRun.stdout).toContain("Production       prod\n");
    expect(dryRun.stdout).toMatch(/prod +- +200000000002 +\$50\/month +needs approval to deploy/);
    expect(dryRun.stdout).toMatch(/dr +- +200000000003 +\$50\/month\n/);

    const unknown = await session(
      [...withEnvironments("staging,prod"), "--approval", "qa", "--print-answers"],
      { reply: aws() },
    );
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain(
      "--approval qa: qa is not an environment here (staging, prod).",
    );
    const wrong = await session(
      [...withEnvironments("staging,prod"), "--production", "live", "--print-answers"],
      { reply: aws() },
    );
    expect(wrong.code).toBe(2);
    expect(wrong.stderr).toContain(
      "--production live: live is not an environment here (staging, prod).",
    );
  });

  it("defaults without a terminal to the last environment, says so, and adds no other approvals", async () => {
    const s = await session([...withEnvironments("staging,live"), "--print-answers"], {
      reply: aws(),
    });
    expect(s.code).toBe(0);
    expect(shape(printed(s))).toEqual([["staging"], ["live", true]]);
    const dryRun = await session([...withEnvironments("staging,live"), "--dry-run"], {
      reply: aws(),
    });
    expect(flat(dryRun.stdout)).toContain(
      "Production live (the last environment; --production chooses another)",
    );
  });

  it("makes both prod and production production, without a question", async () => {
    const s = await session([...withEnvironments("staging,prod,production"), "--print-answers"], {
      reply: aws(),
    });
    expect(s.code).toBe(0);
    expect(shape(printed(s))).toEqual([["staging"], ["prod", true], ["production", true]]);
    // Choosing one of them would leave the other named like production but not marked.
    const chosen = await session(
      [
        ...withEnvironments("staging,prod,production"),
        "--production",
        "production",
        "--print-answers",
      ],
      { reply: aws() },
    );
    expect(chosen.code).toBe(2);
    expect(chosen.stderr).toContain(
      "--production production: prod and production are both named like production, so both are production. Leave out --production and the answers file's production marks, or rename one of them.",
    );
    // On a terminal neither is asked: the approvals question comes first.
    const asked = await session(
      ["acme-platform", "--print-answers", "--environments", "staging,prod,production"],
      { typed: ["", CTRL_C], reply: aws() },
    );
    expect(asked.code).toBe(130);
    expect(asked.stderr).toContain(
      "prod and production always need your approval before they deploy.",
    );
    expect(asked.choices[0]?.options).toEqual(["staging"]);
  });

  it("refuses --production on another environment while one is named prod (exit 2)", async () => {
    const s = await session(
      [...withEnvironments("staging,prod"), "--production", "staging", "--print-answers"],
      { reply: aws() },
    );
    expect(s.code).toBe(2);
    expect(s.stdout).toBe("");
    expect(s.stderr).toContain(
      "--production staging: prod is named like production but isn't marked production; choose it with --production prod, or rename it.",
    );
    // Refused before the summary: nothing about the accounts is shown.
    const dryRun = await session(
      [...withEnvironments("staging,prod"), "--production", "staging", "--dry-run"],
      { reply: aws() },
    );
    expect(dryRun.code).toBe(2);
    expect(dryRun.stdout).not.toContain("Summary");
  });

  it("asks which environment is production when none is named so, and which others need approval", async () => {
    const s = await session(["acme-platform", "--print-answers"], {
      typed: [
        "Another",
        "dev, staging, live",
        "", // production: the last, live
        "dev, staging", // approvals
        ...["Later", "Later", "Later", "Enter", "200000000003"],
        "", // region
        "acme",
        "",
        "@acme/platform",
        "aws-alerts@example.net",
        "",
        "",
        "",
      ],
      reply: aws(),
    });
    expect(s.code).toBe(0);
    expect(s.choices).toContainEqual({
      message:
        "Which environment is production?\nIt serves real users: its deploys always need your approval, and its data gets deletion protection and backups.",
      options: ["dev", "staging", "live"],
    });
    expect(s.stderr).toContain("live always needs your approval before it deploys.");
    expect(s.choices).toContainEqual({
      message:
        "Which other environments also need your approval?\nNone is the default: they deploy as soon as the environment before them has passed.",
      options: ["dev", "staging"],
    });
    expect(shape(printed(s))).toEqual([
      ["dev", true],
      ["staging", true],
      ["live", true],
    ]);
  });

  it("refuses + in an environment name like any other invalid name", async () => {
    const s = await session([...withEnvironments("staging,prod+sandbox"), "--print-answers"], {
      reply: aws(),
    });
    expect(s.code).toBe(2);
    expect(s.stderr).toContain('"prod+sandbox" can\'t be an environment name');
  });
});
