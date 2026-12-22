import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { NX_VERSION, ownVersion, PNPM_VERSION } from "./versions.ts";

const ROOT = path.resolve(import.meta.dirname, "..", "..", "..");

describe("versions", () => {
  it("match the Launchway repository's pnpm and Nx: update src/versions.ts when they change", () => {
    const manifest = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
      packageManager: string;
    };
    expect(`pnpm@${PNPM_VERSION}`).toBe(manifest.packageManager);
    const workspace = readFileSync(path.join(ROOT, "pnpm-workspace.yaml"), "utf8");
    expect(workspace).toMatch(new RegExp(`^ {2}nx: ${NX_VERSION.replaceAll(".", "\\.")}$`, "m"));
  });

  it("reads create-launchway's own version from its package.json", () => {
    const manifest = JSON.parse(
      readFileSync(path.join(import.meta.dirname, "..", "package.json"), "utf8"),
    ) as { version: string };
    expect(ownVersion()).toBe(manifest.version);
  });
});
