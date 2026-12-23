import { readFileSync } from "node:fs";
import { type Profile, parseAwsConfig } from "@launchway/platform-shared";
import { describe, expect, it } from "vitest";
import {
  loginGroups,
  matchLevel,
  profileLabel,
  rankProfiles,
  signInProfile,
  UNKNOWN_ACCOUNT,
} from "./profiles.ts";
import { AWS_CONFIG } from "./test-helpers.ts";

const FIXTURE = parseAwsConfig(readFileSync(AWS_CONFIG, "utf8")).profiles;
const named = (...names: string[]): Profile[] => names.map((name) => ({ name }));
const names = (profiles: readonly Profile[]) => profiles.map((profile) => profile.name);

describe("matchLevel", () => {
  it("matches an account by a word of the profile name, or an alias", () => {
    expect(matchLevel("acme-prod", "prod", [])).toBe(0);
    expect(matchLevel("Acme_Production_Admin", "prod", [])).toBe(0);
    expect(matchLevel("acme-stg", "staging", [])).toBe(0);
    expect(matchLevel("acme-pipelines", "devops", [])).toBe(0);
    expect(matchLevel("acmeprod", "prod", [])).toBe(1);
    expect(matchLevel("acme-sandbox", "prod", [])).toBe(2);
  });

  it("doesn't take devops for dev, or any other account's word for a match", () => {
    expect(matchLevel("acme-devops", "dev", ["devops", "qa", "prod"])).toBe(2);
    expect(matchLevel("acme-dev", "dev", ["devops", "qa", "prod"])).toBe(0);
    expect(matchLevel("acme-devops", "devops", ["dev", "prod"])).toBe(0);
  });
});

describe("rankProfiles", () => {
  const profiles = named("sandbox", "acme-staging", "acme-prod", "acme-devops", "acmeprod");

  it("puts the likely profiles of the account first, keeping the file's order otherwise", () => {
    const { ranked, likely } = rankProfiles(profiles, "prod", ["devops", "staging"], () => false);
    expect(names(ranked)).toEqual([
      "acme-prod",
      "acmeprod",
      "sandbox",
      "acme-staging",
      "acme-devops",
    ]);
    expect(likely?.name).toBe("acme-prod");
  });

  it("has no likely profile when no name matches", () => {
    const { ranked, likely } = rankProfiles(profiles, "qa", ["devops", "prod"], () => false);
    expect(names(ranked)).toEqual(names(profiles));
    expect(likely).toBeUndefined();
  });

  it("leaves out the profiles already taken", () => {
    const { ranked, likely } = rankProfiles(
      profiles,
      "prod",
      [],
      (profile) => profile.name === "acme-prod",
    );
    expect(names(ranked)).not.toContain("acme-prod");
    expect(likely?.name).toBe("acmeprod");
  });
});

describe("profileLabel", () => {
  it("shows the account ID, or that it is unknown until sign-in", () => {
    expect(profileLabel({ name: "acme-devops", account: "123456789012" }, 12)).toBe(
      "acme-devops   123456789012",
    );
    expect(profileLabel({ name: "legacy" }, 12)).toBe(`legacy        ${UNKNOWN_ACCOUNT}`);
    expect(UNKNOWN_ACCOUNT).toBe("account ID unknown until sign-in");
  });
});

describe("loginGroups", () => {
  it("signs in again once for the profiles of one sign-in session, also through source_profile", () => {
    // prod-admin's source profile is acme-devops, of the sso-session acme.
    expect(signInProfile("prod-admin", FIXTURE)?.name).toBe("acme-devops");
    expect(loginGroups(["acme-staging", "prod-admin"], FIXTURE)).toEqual([
      {
        command: "aws sso login --profile acme-staging",
        profiles: ["acme-staging", "prod-admin"],
        ssoSession: "acme",
      },
    ]);
  });

  it("gives one command per profile when the file doesn't show a shared session", () => {
    expect(loginGroups(["legacy", "acme-devops"], FIXTURE)).toEqual([
      { command: "aws sso login --profile legacy", profiles: ["legacy"] },
      {
        command: "aws sso login --profile acme-devops",
        profiles: ["acme-devops"],
        ssoSession: "acme",
      },
    ]);
  });

  it("stops at a source_profile loop or a missing profile", () => {
    const loop: Profile[] = [
      { name: "a", sourceProfile: "b" },
      { name: "b", sourceProfile: "a" },
    ];
    expect(signInProfile("a", loop)?.name).toMatch(/^[ab]$/);
    expect(loginGroups(["missing"], loop)).toEqual([
      { command: "aws sso login --profile missing", profiles: ["missing"] },
    ]);
  });
});
