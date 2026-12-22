import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { awsConfigPath, type ProfileDeps, parseAwsConfig, resolveProfile } from "./aws-profiles.ts";
import {
  type Events,
  EXPIRED,
  FIXTURES,
  fakePrompter,
  fakeRunner,
  identity,
  type Reply,
  tempChoices,
} from "./testing.ts";

const staging = { name: "staging", account: "222222222222", region: "us-east-1" };
const devops = { name: "devops", account: "111111111111", region: "us-east-1" };

function deps(
  fixture: string,
  options: { choose?: string; reply?: (line: string) => Reply; choicesPath?: string } = {},
) {
  const events: Events = [];
  const logs: string[] = [];
  const runner = fakeRunner(events, options.reply);
  const value: ProfileDeps = {
    runner,
    prompter: fakePrompter(events, options.choose === undefined ? {} : { choose: options.choose }),
    log: (line) => logs.push(line),
    configPath: path.join(FIXTURES, fixture),
    choicesPath: options.choicesPath ?? tempChoices(),
  };
  return { deps: value, events, logs };
}

describe("awsConfigPath", () => {
  it("uses AWS_CONFIG_FILE when set, and ~/.aws/config otherwise", () => {
    expect(awsConfigPath({ AWS_CONFIG_FILE: "/tmp/x/config" }, "/home/me")).toBe("/tmp/x/config");
    expect(awsConfigPath({ AWS_CONFIG_FILE: "~/other" }, "/home/me")).toBe("/home/me/other");
    expect(awsConfigPath({}, "/home/me")).toBe("/home/me/.aws/config");
  });
});

describe("parseAwsConfig", () => {
  it("reads IAM Identity Center profiles and sso-session sections", () => {
    const config = parseAwsConfig(readFileSync(path.join(FIXTURES, "sso.config"), "utf8"));
    expect(config.ssoSessions).toEqual(["company"]);
    expect(config.profiles).toEqual([
      {
        name: "company-staging",
        account: "222222222222",
        via: "sso_account_id",
        ssoSession: "company",
        region: "us-east-1",
      },
      {
        name: "company-prod",
        account: "333333333333",
        via: "sso_account_id",
        ssoSession: "company",
        region: "us-east-1",
      },
    ]);
  });

  it("takes a role profile's account from role_arn, whatever its source_profile is", () => {
    const config = parseAwsConfig(readFileSync(path.join(FIXTURES, "role.config"), "utf8"));
    expect(config.profiles).toContainEqual({
      name: "staging-admin",
      account: "222222222222",
      via: "role_arn",
      sourceProfile: "base",
      region: "us-east-1",
    });
  });

  it("reads [default] as the profile named default", () => {
    const config = parseAwsConfig(readFileSync(path.join(FIXTURES, "default.config"), "utf8"));
    expect(config.profiles).toEqual([
      { name: "default", account: "111111111111", via: "sso_account_id", region: "us-east-1" },
    ]);
  });

  it("leaves the account unset when the file doesn't say it", () => {
    const config = parseAwsConfig(readFileSync(path.join(FIXTURES, "none.config"), "utf8"));
    expect(config.profiles.map((p) => [p.name, p.account])).toEqual([
      ["prod", "333333333333"],
      ["tooling", undefined],
      ["legacy", undefined],
    ]);
  });

  it("ignores comments, nested settings and other sections, and merges repeated sections", () => {
    const config = parseAwsConfig(
      [
        "; comment",
        "[services local]",
        "sso_account_id = 999999999999",
        "[profile a]",
        "s3 =",
        "  sso_account_id = 888888888888",
        "[profile a]",
        "sso_account_id = 222222222222",
        "[profile b]",
        "role_arn = arn:aws:iam::12345:role/too-short",
      ].join("\n"),
    );
    expect(config.profiles).toEqual([
      { name: "a", account: "222222222222", via: "sso_account_id" },
      { name: "b" },
    ]);
  });
});

describe("resolveProfile", () => {
  it("finds an IAM Identity Center profile by sso_account_id, without calling AWS", async () => {
    const { deps: d, events } = deps("sso.config");
    expect(await resolveProfile(staging, d)).toBe("company-staging");
    expect(events).toEqual([]);
  });

  it("finds a role profile that uses source_profile by its role_arn", async () => {
    const { deps: d } = deps("role.config");
    expect(await resolveProfile(staging, d)).toBe("staging-admin");
  });

  it("finds the default profile", async () => {
    const { deps: d } = deps("default.config");
    expect(await resolveProfile(devops, d)).toBe("default");
  });

  it("asks once when several profiles match, remembers the choice, and doesn't ask again", async () => {
    const choicesPath = tempChoices();
    const first = deps("several.config", { choose: "staging-admin", choicesPath });
    expect(await resolveProfile(staging, first.deps)).toBe("staging-admin");
    expect(first.events).toEqual(["choose: staging-admin, staging-readonly"]);
    expect(JSON.parse(readFileSync(choicesPath, "utf8"))).toEqual({
      "222222222222": "staging-admin",
    });

    const second = deps("several.config", { choicesPath });
    expect(await resolveProfile(staging, second.deps)).toBe("staging-admin");
    expect(second.events).toEqual([]);
    expect(second.logs.join("\n")).toContain("remembered in .launchway/profiles.local.json");
  });

  it("keeps other accounts' choices when it saves one", async () => {
    const choicesPath = tempChoices();
    mkdirSync(path.dirname(choicesPath), { recursive: true });
    writeFileSync(choicesPath, JSON.stringify({ "333333333333": "company-prod" }));
    const { deps: d } = deps("several.config", { choose: "staging-readonly", choicesPath });
    await resolveProfile(staging, d);
    expect(JSON.parse(readFileSync(choicesPath, "utf8"))).toEqual({
      "333333333333": "company-prod",
      "222222222222": "staging-readonly",
    });
  });

  it("ignores a remembered profile that no longer exists", async () => {
    const choicesPath = tempChoices();
    mkdirSync(path.dirname(choicesPath), { recursive: true });
    writeFileSync(choicesPath, JSON.stringify({ "222222222222": "deleted-profile" }));
    const { deps: d } = deps("sso.config", { choicesPath });
    expect(await resolveProfile(staging, d)).toBe("company-staging");
  });

  it("asks AWS about profiles without an account in the file when none matches", async () => {
    const { deps: d, events } = deps("none.config", {
      reply: (line) =>
        line.includes("--profile legacy") ? identity("222222222222") : identity("444444444444"),
    });
    expect(await resolveProfile(staging, d)).toBe("legacy");
    expect(events).toEqual([
      "aws sts get-caller-identity --profile tooling --output json",
      "aws sts get-caller-identity --profile legacy --output json",
    ]);
  });

  it("explains how to add a profile when none matches", async () => {
    const { deps: d } = deps("none.config", { reply: () => identity("444444444444") });
    const error = await resolveProfile(staging, d).catch((e: Error) => e);
    expect(String(error)).toContain(
      "no AWS profile on this machine signs in to account 222222222222 (staging)",
    );
    expect(String(error)).toContain("Asked AWS about: tooling, legacy.");
    expect(String(error)).toContain("aws configure sso");
    expect(String(error)).toContain("sso_account_id = 222222222222");
    expect(String(error)).toContain("--profile <name>");
  });

  it("suggests `aws sso login` for profiles whose sign-in expired during the search", async () => {
    const { deps: d } = deps("none.config", {
      reply: (line) => (line.includes("--profile legacy") ? EXPIRED : identity("444444444444")),
    });
    const error = await resolveProfile(staging, d).catch((e: Error) => e);
    expect(String(error)).toContain("their sign-in has expired: legacy");
    expect(String(error)).toContain("aws sso login --profile legacy");
  });

  it("reports a missing config file as no profile", async () => {
    const { deps: d } = deps("does-not-exist.config");
    await expect(resolveProfile(staging, d)).rejects.toThrow(
      /Read .*does-not-exist.config: 0 profile/,
    );
  });

  it("uses --profile as given, without reading or saving anything", async () => {
    const { deps: d, events } = deps("several.config");
    expect(await resolveProfile(staging, d, "my-own")).toBe("my-own");
    expect(events).toEqual([]);
    expect(existsSync(d.choicesPath)).toBe(false);
  });
});
