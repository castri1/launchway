import { readFileSync } from "node:fs";
import { parseAwsConfig } from "@launchway/platform-shared";
import { describe, expect, it } from "vitest";
import { parseFlags, UsageError } from "./args.ts";
import { profileList } from "./collect.ts";
import { AWS_CONFIG } from "./test-helpers.ts";

describe("parseFlags", () => {
  it("reads repeatable <key>=<value> flags and one email for all accounts", () => {
    const flags = parseFlags([
      "acme",
      "--environments",
      "dev, qa,staging,prod",
      "--account",
      "dev=later",
      "--account",
      "qa=234567890123",
      "--profile",
      "prod=prod-admin",
      "--alert-email",
      "all@example.net",
      "--alert-email",
      "prod=prod@example.net",
      "--budget",
      "devops=30",
      "--codeowner",
      "@acme/platform",
      "--codeowner",
      "@jane",
      "--github",
      "acme/acme-platform",
      "--no-example",
    ]);
    expect(flags.name).toBe("acme");
    expect(flags.environments).toEqual(["dev", "qa", "staging", "prod"]);
    expect([...flags.accounts]).toEqual([
      ["dev", "later"],
      ["qa", "234567890123"],
    ]);
    expect([...flags.profiles]).toEqual([["prod", "prod-admin"]]);
    expect(flags.alertEmail).toBe("all@example.net");
    expect([...flags.alertEmails]).toEqual([["prod", "prod@example.net"]]);
    expect([...flags.budgets]).toEqual([["devops", 30]]);
    expect(flags.codeowners).toEqual(["@acme/platform", "@jane"]);
    expect(flags.github).toEqual({ owner: "acme", repo: "acme-platform" });
    expect(flags.example).toBe(false);
  });

  it("explains each wrong flag", () => {
    const fails = (argv: string[]) => () => parseFlags(argv);
    expect(fails(["--github", "acme"])).toThrow(/must be <owner>\/<repo>/);
    expect(fails(["--budget", "prod=-5"])).toThrow(/positive number of US dollars/);
    expect(fails(["--account", "prod"])).toThrow(/--account <env>=<id\|later>/);
    expect(fails(["a", "b"])).toThrow(/Give one name, not 2/);
    expect(fails(["--alert-email", "a@example.net", "--alert-email", "b@example.net"])).toThrow(
      /given twice without an account/,
    );
    expect(fails(["--nope"])).toThrow(UsageError);
  });
});

describe("profileList", () => {
  it("lists every profile of the AWS config file with the account it belongs to", () => {
    const { profiles } = parseAwsConfig(readFileSync(AWS_CONFIG, "utf8"));
    expect(profileList(profiles, "/home/me/.aws/config")).toEqual([
      "AWS profiles in /home/me/.aws/config:",
      "   1. acme-devops   123456789012",
      "   2. acme-staging  234567890123",
      "   3. prod-admin    345678901234",
      "   4. legacy        account not in the file: found at the sign-in check",
    ]);
    expect(profiles.map((p) => [p.name, p.via, p.region])).toEqual([
      ["acme-devops", "sso_account_id", "eu-west-1"],
      ["acme-staging", "sso_account_id", "eu-west-1"],
      ["prod-admin", "role_arn", undefined],
      ["legacy", undefined, "us-east-2"],
    ]);
  });

  it("says when there are none", () => {
    expect(profileList([], "/home/me/.aws/config")).toEqual([
      'No AWS profiles in /home/me/.aws/config. Type account IDs, or "later" to fill them in later.',
    ]);
  });
});
