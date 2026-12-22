import { createTreeWithEmptyWorkspace } from "@nx/devkit/testing";
import { describe, expect, it } from "vitest";
import {
  launchwayDependencySpecifier,
  launchwaySchemaPath,
  launchwayTsReference,
} from "./launchway.ts";

describe("how generated projects depend on the Launchway packages", () => {
  const tree = createTreeWithEmptyWorkspace();

  it("takes the version from the repository's catalog", () => {
    expect(launchwayDependencySpecifier(tree, "@launchway/cdk-patterns")).toBe("catalog:");
    expect(launchwayDependencySpecifier(tree, "@launchway/common")).toBe("catalog:");
  });

  it("references the package's folder from the project's folder when the repository develops it", () => {
    const developing = createTreeWithEmptyWorkspace();
    developing.write("packages/cdk-patterns/package.json", "{}");
    expect(
      launchwayTsReference(
        developing,
        "domains/billing/projects/p/infra",
        "@launchway/cdk-patterns",
      ),
    ).toBe("../../../../../packages/cdk-patterns");
    expect(
      launchwayTsReference(developing, "domains/billing/infra", "@launchway/cdk-patterns"),
    ).toBe("../../../packages/cdk-patterns");
  });

  it("references nothing when the repository installs the package from npm", () => {
    expect(
      launchwayTsReference(tree, "domains/billing/infra", "@launchway/cdk-patterns"),
    ).toBeUndefined();
    expect(launchwayTsReference(tree, "domains/billing/projects/p/app", "@launchway/common")).toBe(
      undefined,
    );
  });

  it("finds a file the package ships in packages/ when the repository develops it", () => {
    const developing = createTreeWithEmptyWorkspace();
    developing.write("packages/cdk-patterns/package.json", "{}");
    expect(
      launchwaySchemaPath(
        developing,
        "domains/billing/infra",
        "@launchway/cdk-patterns",
        "schemas/flags.schema.json",
      ),
    ).toBe("../../../packages/cdk-patterns/schemas/flags.schema.json");
  });

  it("finds a file the package ships in node_modules when the repository installs it", () => {
    expect(
      launchwaySchemaPath(
        tree,
        "domains/billing/infra",
        "@launchway/cdk-patterns",
        "schemas/flags.schema.json",
      ),
    ).toBe("../../../node_modules/@launchway/cdk-patterns/schemas/flags.schema.json");
  });

  it("rejects a package it doesn't know", () => {
    expect(() => launchwayDependencySpecifier(tree, "@launchway/nope")).toThrow(
      /not a Launchway package the generators know/,
    );
  });
});
