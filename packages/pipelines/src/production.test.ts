import type { Environment } from "@launchway/config";
import { describe, expect, it } from "vitest";
import { only, synth, type Template, threeEnvironments } from "./test-helpers.ts";

interface Stage {
  Name: string;
  Actions: { Name: string; RunOrder?: number }[];
}

function stages(environments: readonly Environment[]): Record<string, string[]> {
  const { templates } = synth({ environments });
  const pipeline = only(
    templates.get("pipeline-orders-infra") as Template,
    "AWS::CodePipeline::Pipeline",
  );
  return Object.fromEntries(
    ((pipeline.Properties?.Stages ?? []) as Stage[]).map((s) => [
      s.Name,
      s.Actions.map((a) => a.Name),
    ]),
  );
}

describe("production that is not the last environment", () => {
  const [dev, , prod] = threeEnvironments as [Environment, Environment, Environment];
  const staging: Environment = { ...dev, name: "staging", account: "300000000003" };
  const dr: Environment = {
    ...dev,
    name: "dr",
    account: "500000000005",
    cidr: "10.40.0.0/16",
  };

  it("approves before prod (production) and deploys dr after it without an approval", () => {
    expect(stages([staging, { ...prod, production: true }, dr])).toEqual({
      Source: ["Source"],
      Build: ["Build"],
      staging: ["Deploy"],
      prod: ["Prepare", "Approve", "Deploy"],
      dr: ["Deploy"],
    });
  });

  it("approves before every production environment", () => {
    expect(
      stages([
        staging,
        { ...prod, production: true },
        { ...dr, production: true, accountSetupVersion: 1 },
      ]),
    ).toEqual({
      Source: ["Source"],
      Build: ["Build"],
      staging: ["Deploy"],
      prod: ["Prepare", "Approve", "Deploy"],
      dr: ["Prepare", "Approve", "Deploy"],
    });
  });

  it("stops before production without the change-set role, and so before dr", () => {
    expect(
      Object.keys(
        stages([staging, { ...prod, production: true, accountSetupVersion: undefined }, dr]),
      ),
    ).toEqual(["Source", "Build", "staging"]);
  });
});
