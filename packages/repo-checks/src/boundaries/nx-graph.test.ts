import type { ProjectGraph } from "@nx/devkit";
import { describe, expect, it } from "vitest";
import { boundaryDependencies } from "./nx-graph.ts";

const project = (name: string, root: string) => ({
  name,
  type: "lib" as const,
  data: { root, tags: [] },
});
const npm = (name: string, packageName: string, version: string) => ({
  name: `npm:${name}`,
  type: "npm" as const,
  data: { packageName, version },
});

describe("boundaryDependencies", () => {
  it("keeps edges between projects and to Launchway's npm packages, and drops other npm packages", () => {
    // The shape of a repository created with Launchway: Launchway is installed from npm.
    const graph = {
      nodes: {
        "platform-pipelines": project("platform-pipelines", "platform/pipelines"),
        "orders-api-infra": project("orders-api-infra", "domains/orders/projects/orders-api/infra"),
        "orders-api": project("orders-api", "domains/orders/projects/orders-api/app"),
      },
      externalNodes: {
        "npm:@launchway/pipelines": npm("@launchway/pipelines", "@launchway/pipelines", "1.0.0"),
        "npm:@launchway/nx@0.9.0": npm("@launchway/nx@0.9.0", "@launchway/nx", "0.9.0"),
        "npm:create-launchway": npm("create-launchway", "create-launchway", "1.0.0"),
        "npm:aws-cdk-lib": npm("aws-cdk-lib", "aws-cdk-lib", "2.0.0"),
      },
      dependencies: {
        "platform-pipelines": [
          { source: "platform-pipelines", target: "npm:@launchway/pipelines", type: "static" },
          { source: "platform-pipelines", target: "npm:aws-cdk-lib", type: "static" },
        ],
        "orders-api-infra": [
          { source: "orders-api-infra", target: "orders-api", type: "implicit" },
          { source: "orders-api-infra", target: "npm:@launchway/nx@0.9.0", type: "static" },
          { source: "orders-api-infra", target: "npm:create-launchway", type: "static" },
        ],
        "orders-api": [],
        "npm:aws-cdk-lib": [
          { source: "npm:aws-cdk-lib", target: "npm:@launchway/pipelines", type: "static" },
        ],
      },
    } as unknown as ProjectGraph;
    expect(boundaryDependencies(graph)).toEqual([
      {
        source: "platform-pipelines",
        target: "npm:@launchway/pipelines",
        targetPackage: "@launchway/pipelines",
      },
      { source: "orders-api-infra", target: "orders-api" },
      {
        source: "orders-api-infra",
        target: "npm:@launchway/nx@0.9.0",
        targetPackage: "@launchway/nx",
      },
      {
        source: "orders-api-infra",
        target: "npm:create-launchway",
        targetPackage: "create-launchway",
      },
    ]);
  });
});
