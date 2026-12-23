import { describe, expect, it } from "vitest";
import { parseFlags, USAGE, UsageError } from "./args.ts";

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
    expect(flags.verbose).toBe(false);
  });

  it("reads production and approvals", () => {
    const flags = parseFlags([
      "acme",
      "--environments",
      "dev,qa,staging,sandbox,prod",
      "--production",
      "prod",
      "--approval",
      "qa",
      "--approval",
      "staging",
    ]);
    expect(flags.environments).toEqual(["dev", "qa", "staging", "sandbox", "prod"]);
    expect(flags.production).toBe("prod");
    expect(flags.approvals).toEqual(["qa", "staging"]);
    expect(USAGE).toMatch(/--production <env> {2,}The production environment/);
    expect(USAGE).toMatch(/--approval <env> {2,}Another environment that needs approval/);
    expect(USAGE).toContain("dev,qa,staging,sandbox,prod");
    expect(USAGE).not.toContain("+");
  });

  it("reads --verbose, which the help describes", () => {
    expect(parseFlags(["acme", "--verbose"]).verbose).toBe(true);
    expect(USAGE).toMatch(/--verbose {2,}Also show the details/);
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
