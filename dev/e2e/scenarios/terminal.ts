/**
 * (g) In a person's terminal, the example repository's `pnpm check` and `pnpm test <project>`
 * finish. Every other scenario runs without a terminal and with `CI=true`, where Vitest never
 * watches; in a terminal, plain `vitest` waits for file changes after the first run, so a test
 * target that runs it never ends (0.1.0 to 0.3.0 did that). Here the commands run in a
 * pseudo-terminal (`script`), without `CI` or the variables by which Vitest detects a CI
 * service or an AI agent, and must exit within a time limit. A first command checks that
 * Vitest would watch by default in that terminal, so the scenario can't pass for the wrong
 * reason; a last one checks that a person can still watch on purpose, as AGENTS.md says.
 */
import path from "node:path";
import { assert, type Context, cleanEnv, Failure, type Scenario } from "../lib.ts";

/** Variables by which Vitest (std-env) or Nx detect a CI service or an AI agent. */
const DETECTED =
  /^(CI|CONTINUOUS_INTEGRATION|BUILD_ID|BUILD_NUMBER|RUN_ID|GITHUB_ACTIONS|GITLAB_CI|CIRCLECI|TF_BUILD|BUILDKITE|JENKINS_URL|TEAMCITY_VERSION|CODEBUILD_BUILD_ARN|AI_AGENT|CLAUDECODE|CLAUDE_CODE\w*|GEMINI_CLI|CODEX_SANDBOX|CODEX_THREAD_ID|OPENCODE|AUGMENT_AGENT|GOOSE_PROVIDER|JUNIE_DATA|JUNIE_SHIM_PATH|COPILOT_AGENT|COPILOT_CLI|CURSOR_AGENT|REPL_ID)$/;

/** The scenario environment as a person's terminal has it: those variables removed. */
function personEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { CI: undefined };
  for (const name of Object.keys(cleanEnv())) {
    if (DETECTED.test(name)) env[name] = undefined;
  }
  return { ...env, ...extra };
}

const shellQuote = (arg: string) => `'${arg.replaceAll("'", "'\\''")}'`;

/**
 * `command args…` in a pseudo-terminal, as `script` gives one on macOS and Linux (as
 * dev/release/release.ts does for npm). Its stdin is /dev/null, so it never reads a key, and
 * `script` exits with the command's exit code.
 */
export function inTerminal(command: string, args: readonly string[]): [string, string[]] {
  if (process.platform === "linux") {
    const quoted = [command, ...args].map(shellQuote).join(" ");
    return ["script", ["--quiet", "--return", "--command", quoted, "/dev/null"]];
  }
  return ["script", ["-q", "/dev/null", command, ...args]];
}

/** A test target that never ends is the reason a command here times out. */
const HINT =
  'If the log shows Vitest\'s "Waiting for file changes", a test target runs Vitest in watch mode: the @nx/vitest plugin in nx.json needs "testMode": "run" (the 0.3.1 migration run-vitest-once adds it).';

/** Minutes: far more than the commands take, even on a cold CI runner. */
const CHECK_TIMEOUT = 10 * 60_000;
const TEST_TIMEOUT = 5 * 60_000;

async function finishes(
  ctx: Context,
  repo: string,
  args: readonly string[],
  timeout: number,
): Promise<void> {
  const started = Date.now();
  // Not from the cache: the tests must really run, in this terminal.
  const [command, scriptArgs] = inTerminal("pnpm", args);
  try {
    await ctx.run(command, scriptArgs, {
      cwd: repo,
      env: personEnv({ NX_SKIP_NX_CACHE: "true" }),
      timeout,
    });
  } catch (error) {
    if (error instanceof Failure && error.message.includes("timed out")) {
      throw new Failure(
        `\`pnpm ${args.join(" ")}\` did not finish in a terminal within ${timeout / 60_000} minutes. ${HINT}\n${error.message}`,
      );
    }
    throw error;
  }
  ctx.step(`pnpm ${args.join(" ")} finished in ${Math.round((Date.now() - started) / 1000)}s`);
}

export const terminal: Scenario = {
  name: "terminal",
  description:
    "in a terminal (a pseudo-terminal, no CI variable), the example repository's `pnpm check` and `pnpm test <project>` finish instead of waiting in Vitest's watch mode",
  needs: ["create-launchway", "preset"],
  after: ["example"],
  async run(ctx) {
    const repo = ctx.shared.get("example.repo");
    assert(repo !== undefined, "the `example` scenario did not leave a repository.");

    ctx.step("in this terminal, Vitest would watch by default");
    const [probe, probeArgs] = inTerminal("node", [
      "--input-type=module",
      "-e",
      'import { configDefaults } from "vitest/config"; console.log("vitest-watch-default=" + configDefaults.watch);',
    ]);
    const probed = await ctx.run(probe, probeArgs, {
      cwd: repo,
      env: personEnv(),
      timeout: 60_000,
    });
    assert(
      probed.includes("vitest-watch-default=true"),
      `Vitest would not watch by default in the scenario's terminal (no terminal, or a CI or agent variable that DETECTED in dev/e2e/scenarios/terminal.ts misses), so the scenario would prove nothing:\n${probed}`,
    );

    ctx.step("pnpm check in a terminal (uncached)");
    await finishes(ctx, repo, ["check"], CHECK_TIMEOUT);
    ctx.step("pnpm test @platform/config in a terminal (uncached)");
    await finishes(ctx, repo, ["test", "@platform/config"], TEST_TIMEOUT);

    ctx.step("pnpm exec vitest in a project's folder still watches, on purpose");
    const [watch, watchArgs] = inTerminal("pnpm", ["exec", "vitest"]);
    await ctx.runFailing("Waiting for file changes", watch, watchArgs, {
      cwd: path.join(repo, "platform", "config"),
      env: personEnv(),
      timeout: 45_000,
    });
  },
};
