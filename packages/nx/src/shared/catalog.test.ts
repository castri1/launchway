import { describe, expect, it } from "vitest";
import { addCatalogEntry, hasCatalog, readCatalog, setCatalogVersion } from "./catalog.ts";

const YAML = `packages:
  - packages/*

catalog:
  # Launchway
  "@launchway/nx": 0.1.0 # lockstep
  '@launchway/config': "0.1.0"
  "@typescript/native": npm:typescript@7.1.2
  nx: 24.1.1

minimumReleaseAge: 4320
`;

describe("the catalog", () => {
  it("is read with quoted keys, quoted values, aliases and comments", () => {
    expect([...readCatalog(YAML)]).toEqual([
      ["@launchway/nx", "0.1.0"],
      ["@launchway/config", "0.1.0"],
      ["@typescript/native", "npm:typescript@7.1.2"],
      ["nx", "24.1.1"],
    ]);
    expect(hasCatalog(YAML)).toBe(true);
    expect(readCatalog("packages: []\n").size).toBe(0);
  });

  it("changes a version in place, keeping quoting and comments", () => {
    let yaml = setCatalogVersion(YAML, "@launchway/nx", "0.2.0");
    yaml = setCatalogVersion(yaml, "@launchway/config", "0.2.0");
    expect(yaml).toBe(
      YAML.replace(
        '"@launchway/nx": 0.1.0 # lockstep',
        '"@launchway/nx": 0.2.0 # lockstep',
      ).replace(`'@launchway/config': "0.1.0"`, `'@launchway/config': 0.2.0`),
    );
    expect(setCatalogVersion(YAML, "missing", "1.0.0")).toBe(YAML);
  });

  it("adds an entry, quoting a scoped name", () => {
    expect(addCatalogEntry(YAML, "@nx/js", "24.1.1")).toContain(
      '  "@nx/js": 24.1.1\n  "@typescript/native"',
    );
    expect(addCatalogEntry(YAML, "nx", "9.9.9")).toBe(YAML);
  });
});
