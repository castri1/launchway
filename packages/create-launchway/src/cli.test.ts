import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { EXPIRED, type Reply } from "@launchway/platform-shared/testing";
import { describe, expect, it } from "vitest";
import { USAGE } from "./args.ts";
import type { AnswersFile } from "./collect.ts";
import {
  ALL_FLAGS,
  listTree,
  NO_GH,
  type Session,
  session,
  signsInTo,
  tempDir,
} from "./test-helpers.ts";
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
  it("asks every question with its default, checks the profiles and confirms before creating", async () => {
    const s = await session([], {
      typed: [
        "acme-platform", // name
        "", // environments: staging, prod
        "1", // devops: acme-devops
        "", // staging: the guess, acme-staging
        "later", // prod
        "", // region: the devops profile's
        "acme", // GitHub owner
        "", // repository: the name
        "@acme/platform",
        "aws-alerts@example.net",
        "", // the same email everywhere
        "", // keep the budgets
        "", // no example
        "n", // don't create
      ],
      reply: aws(),
    });
    expect(s.code).toBe(1);
    expect(s.stdout).toContain(`AWS profiles in ${path.join("fixtures", "aws.config")}`.slice(-8));
    for (const line of [
      "Repository name (the folder to create): acme-platform",
      "Choose a number [1]: ",
      "   1. acme-devops   123456789012",
      "   2. acme-staging  234567890123",
      "   3. prod-admin    345678901234",
      "   4. legacy        account not in the file: found at the sign-in check",
      'The devops account (it holds the pipelines): a profile number, a 12-digit account ID, "later" [1]: 1',
      'The staging account: a profile number, a 12-digit account ID, "later" [2]: ',
      'The prod account: a profile number, a 12-digit account ID, "later" [3]: later',
      "AWS region of every account [eu-west-1]: ",
      "  Profile acme-devops signs in to 123456789012 (devops).",
      "GitHub repository name [acme-platform]: ",
      "Send the alerts of every account (devops, staging, prod) to aws-alerts@example.net? [Y/n]: ",
      "devops $20, staging $50, prod $50. Keep them? [Y/n]: ",
      "design.md section 8)? [y/N]: ",
      "Fixed: $0 a month in every account.",
      "    prod     later (333333333333 until then)  -             aws-alerts@example.net  $50/month  approval before it",
      "? [Y/n]: n",
      "Stopped. Nothing was created.",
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
        "3", // another list
        "Dev, prod", // wrong: uppercase
        "dev,qa,prod",
        "4", // devops: legacy, account found at the sign-in check
        "12345", // wrong: not 12 digits
        "567890123456", // dev
        "later", // qa: allowed (second environment)
        "later", // prod: third environment, not allowed
        "3", // prod: prod-admin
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
    expect(s.stderr).toContain("Only devops and the first two environments may be left for later");
    expect(s.stderr).toContain('"not-an-email" is not an email address.');
    expect(s.stderr).toContain("Type a positive number of US dollars.");
    expect(s.code).toBe(0);
    expect(printed(s)).toEqual({
      name: "acme-platform",
      region: "us-east-2",
      github: { owner: "acme", repo: "platform" },
      devops: { account: "456789012345", alertEmail: "devops@example.net", budgetUsd: 30 },
      environments: [
        { name: "dev", account: "567890123456", alertEmail: "devops@example.net", budgetUsd: 50 },
        { name: "qa", alertEmail: "qa@example.net", budgetUsd: 75 },
        { name: "prod", account: "345678901234", alertEmail: "devops@example.net", budgetUsd: 50 },
      ],
      codeowners: ["@acme"],
      example: true,
      profiles: { devops: "legacy", prod: "prod-admin" },
    });
  });

  it("asks for the account of a profile the sign-in check couldn't read", async () => {
    const s = await session(["acme-platform", "--print-answers", "--environments", "prod"], {
      typed: [
        "4",
        "later",
        "",
        "456789012345",
        "acme",
        "",
        "@acme/platform",
        "a@example.net",
        "",
        "",
        "",
      ],
      reply: aws({ legacy: EXPIRED }),
    });
    expect(s.stderr).toContain("Warning: Profile legacy (devops) could not sign in");
    expect(s.stderr).toContain("aws sso login --profile legacy");
    expect(s.stderr).toContain(
      'Account ID of profile legacy (devops): 12 digits, or "later": 456789012345',
    );
    expect(s.code).toBe(0);
    expect(printed(s).devops.account).toBe("456789012345");
    expect(printed(s).profiles).toEqual({ devops: "legacy" });
  });

  it("stops when the input ends before every question is answered", async () => {
    const s = await session([], { typed: ["acme-platform"] });
    expect(s.code).toBe(1);
    expect(s.stderr).toContain(
      'create-launchway: the input ended before "Environments, in deployment order:',
    );
  });

  it("refuses two accounts that are the same", async () => {
    const s = await session(["acme-platform", "--print-answers"], {
      typed: ["", "1", "123456789012", "2"],
      reply: aws(),
    });
    expect(s.stderr).toContain(
      "Account 123456789012 is already devops's; each account must be different.",
    );
  });

  it("refuses a folder that exists and is not empty", async () => {
    const cwd = tempDir();
    mkdirSync(path.join(cwd, "acme-platform"));
    writeFileSync(path.join(cwd, "acme-platform", "README.md"), "mine\n");
    const s = await session(["acme-platform"], { cwd, typed: [] });
    expect(s.code).toBe(1);
    expect(s.stderr).toContain("acme-platform already exists and is not empty");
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
      "pnpm exec nx g @launchway/nx:preset --answers=<temporary>/answers.json --no-interactive",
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
        { name: "prod", alertEmail: "aws-alerts@example.net", budgetUsd: 50 },
      ],
      codeowners: ["@acme/platform"],
      example: false,
      profiles: { devops: "acme-devops", staging: "acme-staging" },
    });
    expect(first.stderr).toContain("Profile acme-devops signs in to 123456789012 (devops).");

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
        { name: "prod", account: "345678901234", alertEmail: "prod@example.net", budgetUsd: 80 },
      ],
      codeowners: ["@acme/ops"],
      example: false,
    });
    expect(s.events).toEqual([]);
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
  it("warns about an expired sign-in and goes on", async () => {
    const s = await session([...ALL_FLAGS, "--dry-run"], {
      reply: aws({ "acme-staging": EXPIRED }),
    });
    expect(s.code).toBe(0);
    expect(s.stdout).toContain("Warning: Profile acme-staging (staging) could not sign in");
    expect(s.stdout).toContain("aws sso login --profile acme-staging");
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
    expect(found.stdout).toMatch(/devops\s+456789012345\s+legacy/);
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
    expect(s.stderr).toContain("trusts it by name");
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
            : aws()(line),
    });
    expect(unknown.code).toBe(0);
    expect(printed(unknown).github.ids).toBeUndefined();
    expect(unknown.stderr).toContain("acme/acme-platform is not on GitHub yet");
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
    expect(s.stdout).toContain(
      "The prices are us-east-1's: in eu-west-1, the region you chose, they differ.",
    );
    const east = await session([...ALL_FLAGS, "--region", "us-east-1", "--dry-run"], {
      reply: aws(),
    });
    expect(east.code).toBe(0);
    expect(east.stdout).toContain("What it costs (estimates for us-east-1");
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
    const target = path.join(cwd, "acme-platform");
    for (const line of [
      `Dry run: nothing was written. In ${target}, create-launchway would:`,
      `  3. run: pnpm add -D nx@${NX_VERSION} @launchway/nx@${ownVersion()}   (registry: http://localhost:4873/)`,
      `  ${path.join(target, "package.json")}:`,
      `  ${path.join(target, "pnpm-workspace.yaml")}:`,
      `  ${path.join(target, ".launchway", "profiles.local.json")}:`,
      '        "123456789012": "acme-devops",',
      "      minimumReleaseAgeStrict: true",
    ]) {
      expect(s.stdout).toContain(line);
    }
  });
});
