import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { declarationLocation, frameLocation } from "./templates.ts";

const root = mkdtempSync(path.join(tmpdir(), "knowledge-frames-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const write = (file: string) => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), "");
};
write("domains/shop/projects/cart-api/infra/src/stack.ts");
write("packages/cdk-patterns/src/api.ts");
// A git worktree inside this checkout, as coding agents create: its .git is a file.
write(".claude/worktrees/agent-1/.git");
write(".claude/worktrees/agent-1/domains/shop/projects/cart-api/infra/src/stack.ts");

const STACK = "domains/shop/projects/cart-api/infra/src/stack.ts";
const frame = (file: string) => `    at Object.build (file://${file}:3:15)`;

describe("frameLocation", () => {
  it("makes a path in this checkout relative to it", () => {
    expect(frameLocation(frame(`${root}/${STACK}`), root)).toBe(STACK);
    expect(frameLocation(`    at ${root}/${STACK}:3:15`, root)).toBe(STACK);
  });

  it("finds a file of another checkout here by the longest ending that exists", () => {
    expect(frameLocation(frame(`/elsewhere/main/${STACK}`), root)).toBe(STACK);
    expect(frameLocation(frame("/elsewhere/main/packages/cdk-patterns/src/api.ts"), root)).toBe(
      "packages/cdk-patterns/src/api.ts",
    );
    // The main working tree, seen from a worktree inside it.
    expect(
      frameLocation(frame(`${root}/${STACK}`), path.join(root, ".claude/worktrees/agent-1")),
    ).toBe(STACK);
  });

  it("does not take a worktree inside this checkout for this checkout", () => {
    expect(frameLocation(frame(`${root}/.claude/worktrees/agent-1/${STACK}`), root)).toBe(STACK);
  });

  it("gives null for a dependency, or a file that is not in this checkout", () => {
    expect(
      frameLocation(
        frame("/elsewhere/main/node_modules/@launchway/cdk-patterns/dist/api.js"),
        root,
      ),
    ).toBeNull();
    expect(
      frameLocation(frame(`${root}/node_modules/aws-cdk-lib/core/lib/stack.js`), root),
    ).toBeNull();
    expect(
      frameLocation(frame("/elsewhere/main/domains/gone/infra/src/stack.ts"), root),
    ).toBeNull();
    expect(frameLocation("    at new Promise (<anonymous>)", root)).toBeNull();
  });
});

describe("declarationLocation", () => {
  it("is the repository file, or an installed package's file from the package's name", () => {
    expect(declarationLocation(`${root}/${STACK}:3`, root)).toBe(STACK);
    expect(
      declarationLocation(
        `${root}/node_modules/.pnpm/@launchway+cdk-patterns@0.2.0/node_modules/@launchway/cdk-patterns/dist/api.js:12`,
        root,
      ),
    ).toBe("@launchway/cdk-patterns/dist/api.js");
    expect(declarationLocation("/elsewhere/node_modules/some-lib/index.js:1", root)).toBe(
      "some-lib/index.js",
    );
    expect(
      declarationLocation("/elsewhere/main/domains/gone/infra/src/stack.ts:1", root),
    ).toBeNull();
  });
});
