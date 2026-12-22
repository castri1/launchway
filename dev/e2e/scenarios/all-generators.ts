/**
 * (d) In a clone of the repository `create` made: every generator combination (a domain, an
 * event, the four project kinds, a worker on another domain's event, a dry run) and the failures
 * they must report, then `pnpm knowledge` and `pnpm check`, with no hand edits.
 */
import path from "node:path";
import { assert, type Scenario } from "../lib.ts";
import { createdRepo, prepareForCheck, stageAll, unstagedChanges } from "./common.ts";

const OWNERS = ["--owners", "@example-org/platform"];

export const allGenerators: Scenario = {
  name: "all-generators",
  description: "every generator in a created repository, then `pnpm knowledge` and `pnpm check`",
  needs: ["create-launchway", "preset"],
  after: ["create"],
  async run(ctx) {
    // A clone, as a person or an agent starts from, so `update` keeps the original. It has the
    // first commit and origin/main, which `pnpm check:contracts` compares with, and a git
    // repository for the root `prepare` script (lefthook installs the git hooks in it).
    const source = createdRepo(ctx);
    const repo = path.join(ctx.dir, "repo");
    const dirty = await ctx.run("git", ["status", "--porcelain"], { cwd: source });
    assert(dirty.trim() === "", `the created repository has uncommitted changes:\n${dirty}`);
    await ctx.run("git", ["clone", "--quiet", source, repo]);
    ctx.step("cloned the created repository; installing");
    await ctx.run("pnpm", ["install", "--frozen-lockfile", "--reporter=append-only"], {
      cwd: repo,
    });
    await prepareForCheck(ctx, repo);
    await stageAll(ctx, repo);

    const launchway = (args: readonly string[]) =>
      ctx.run("pnpm", ["exec", "launchway", "new", ...args], { cwd: repo });
    const launchwayFails = (expected: string | RegExp, args: readonly string[]) =>
      ctx.runFailing(expected, "pnpm", ["exec", "launchway", "new", ...args], { cwd: repo });

    ctx.step("dry runs write nothing");
    await launchway(["domain", "demo", ...OWNERS, "--dry-run"]);
    const written = await unstagedChanges(ctx, repo);
    assert(written.length === 0, `--dry-run changed files:\n${written.join("\n")}`);

    ctx.step("domain, event, the four project kinds and a cross-domain worker");
    await launchway(["domain", "demo", ...OWNERS]);
    await launchway(["event", "demo", "ThingHappened", "--producer", "things-api"]);
    await launchwayFails("has no event NothingHappened", [
      "project",
      "demo",
      "nothing-worker",
      "--kind",
      "worker",
      "--lang",
      "ts",
      "--event",
      "NothingHappened",
    ]);
    await launchwayFails(/new event demo/, [
      "project",
      "demo",
      "nothing-worker",
      "--kind",
      "worker",
      "--lang",
      "ts",
    ]);
    await launchwayFails("Unknown domain", [
      "project",
      "nowhere",
      "some-api",
      "--kind",
      "api",
      "--lang",
      "ts",
    ]);
    await launchway(["project", "demo", "things-api", "--kind", "api", "--lang", "ts"]);
    await launchwayFails("already exists", [
      "project",
      "demo",
      "things-api",
      "--kind",
      "api",
      "--lang",
      "ts",
    ]);
    await launchway(["project", "demo", "things-py-api", "--kind", "api", "--lang", "python"]);
    await launchway([
      "project",
      "demo",
      "thing-worker",
      "--kind",
      "worker",
      "--lang",
      "ts",
      "--event",
      "ThingHappened",
    ]);
    await launchway([
      "project",
      "demo",
      "thing-py-worker",
      "--kind",
      "worker",
      "--lang",
      "python",
      "--event",
      "ThingHappened",
    ]);
    await launchway(["domain", "demo-partners", ...OWNERS]);
    // Nx project names (which also name the pipelines) are unique across domains.
    await launchwayFails("already taken", [
      "project",
      "demo-partners",
      "things-api",
      "--kind",
      "api",
      "--lang",
      "ts",
    ]);
    await launchway([
      "project",
      "demo-partners",
      "thing-listener",
      "--kind",
      "worker",
      "--lang",
      "python",
      "--event",
      "demo/ThingHappened",
    ]);

    // No install here: the generators install what they add.
    ctx.step("pnpm knowledge");
    await ctx.run("pnpm", ["knowledge"], { cwd: repo });
    ctx.step("pnpm check");
    await ctx.run("pnpm", ["check"], { cwd: repo });
  },
};
