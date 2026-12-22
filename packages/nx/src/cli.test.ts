import { describe, expect, it } from "vitest";
import { generatorNames, HelpRequested, nxArgs, UsageError } from "./cli.ts";

const generators = generatorNames();

describe("pnpm new", () => {
  it("lists the plugin's generators", () => {
    expect([...generators].sort()).toEqual(["domain", "event", "project"]);
  });

  it("maps its arguments onto nx g", () => {
    expect(
      nxArgs(
        ["project", "billing", "invoice-api", "--kind", "api", "--lang", "ts"],
        true,
        generators,
      ),
    ).toEqual([
      "g",
      "@launchway/nx:project",
      "billing",
      "invoice-api",
      "--kind",
      "api",
      "--lang",
      "ts",
    ]);
    expect(nxArgs(["domain", "billing", "--dry-run"], true, generators)).toEqual([
      "g",
      "@launchway/nx:domain",
      "billing",
      "--dry-run",
    ]);
  });

  it("never prompts without a terminal", () => {
    expect(nxArgs(["event", "billing", "InvoicePaid"], false, generators)).toEqual([
      "g",
      "@launchway/nx:event",
      "billing",
      "InvoicePaid",
      "--no-interactive",
    ]);
    expect(nxArgs(["domain", "x", "--interactive=false"], false, generators)).not.toContain(
      "--no-interactive",
    );
  });

  it("explains its usage", () => {
    expect(() => nxArgs([], true, generators)).toThrow(UsageError);
    expect(() => nxArgs(["migration"], true, generators)).toThrow(
      'Unknown generator "migration". Generators: domain, project, event.',
    );
  });

  it("shows its usage for --help anywhere, and passes --help after a generator to Nx", () => {
    for (const argv of [[], ["--help"], ["-h"], ["--dry-run", "--help"], ["migration", "-h"]]) {
      expect(() => nxArgs(argv, true, generators)).toThrow(HelpRequested);
    }
    expect(() => nxArgs(["migration"], true, generators)).not.toThrow(HelpRequested);
    expect(nxArgs(["project", "billing", "--help"], true, generators)).toEqual([
      "g",
      "@launchway/nx:project",
      "billing",
      "--help",
    ]);
  });
});
