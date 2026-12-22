import { describe, expect, it } from "vitest";
import { closestNames, nxArgs, parseArgs } from "./run-target.ts";

describe("nxArgs", () => {
  it("runs the target for every project when no project is given", () => {
    expect(nxArgs(["test"], undefined)).toEqual([
      "run-many",
      "-t",
      "test",
      "--outputStyle=static-failures-only",
    ]);
  });

  it("runs one project's target", () => {
    expect(nxArgs(["test"], "launchway-common")).toEqual([
      "run",
      "launchway-common:test",
      "--outputStyle=static-failures-only",
    ]);
  });

  it("runs several targets for one project", () => {
    expect(nxArgs(["lint", "typecheck"], "@launchway/common")).toEqual([
      "run-many",
      "-t",
      "lint",
      "typecheck",
      "-p",
      "@launchway/common",
      "--outputStyle=static-failures-only",
    ]);
  });

  it("passes extra arguments on to nx", () => {
    expect(nxArgs(["test"], "x", ["--skip-nx-cache"])).toEqual([
      "run",
      "x:test",
      "--outputStyle=static-failures-only",
      "--skip-nx-cache",
    ]);
  });
});

describe("parseArgs", () => {
  it.each([
    [["test"], { targets: ["test"], project: undefined, extra: [] }],
    [["test", "orders-api"], { targets: ["test"], project: "orders-api", extra: [] }],
    [
      ["lint,typecheck,test"],
      { targets: ["lint", "typecheck", "test"], project: undefined, extra: [] },
    ],
    [["test", "x", "--", "--verbose"], { targets: ["test"], project: "x", extra: ["--verbose"] }],
  ])("reads %j", (argv, expected) => {
    expect(parseArgs(argv)).toEqual(expected);
  });

  it.each([[[]], [["test", "a", "b"]], [[","]]])("rejects %j with the usage", (argv) => {
    expect(() => parseArgs(argv)).toThrow(/^usage: launchway-run /);
  });
});

describe("closestNames", () => {
  const names = [
    "@launchway/cdk-patterns",
    "@launchway/common",
    "@platform/config",
    "@launchway/repo-checks",
    "launchway-common",
    "orders-api-app",
    "orders-api-infra",
  ];

  it.each([
    ["launchway-comon", ["launchway-common", "@launchway/common"]],
    ["common", ["@launchway/common", "launchway-common"]],
    ["orders-api", ["orders-api-app", "orders-api-infra"]],
    ["repo-check", ["@launchway/repo-checks"]],
    ["@launchway/comon", ["@launchway/common", "launchway-common"]],
  ])("suggests names close to %s", (name, expected) => {
    expect(closestNames(name, names)).toEqual(expected);
  });

  it("suggests nothing for an unrelated name", () => {
    expect(closestNames("zzzzzzzzzz", names)).toEqual([]);
  });

  it("returns at most the limit", () => {
    expect(closestNames("a", names, 2)).toHaveLength(2);
  });
});
