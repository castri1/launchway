/**
 * `pnpm e2e`: the end-to-end test of Launchway's npm packages (design.md section 10, "Tested end
 * to end in CI"). Slow and needs the network, so not part of `pnpm check`.
 *
 * 1. Starts a local npm registry (Verdaccio, registry.ts).
 * 2. Publishes every package in packages/ at 0.0.1-e2e.<run>.1 from a worktree of HEAD
 *    (publish.ts): uncommitted changes are not tested.
 * 3. Runs the scenarios (scenarios/), each in its own folder, with every command isolated: the
 *    local registry, CI=true, a fake home with a fake AWS config, no AWS credentials or tokens.
 *    A scenario that needs a feature the commit lacks is SKIPPED, with the reason.
 * 4. Stops the registry, removes the worktree and prints a summary with timings.
 *
 *   pnpm e2e [--only <scenario>[,<scenario>…]] [--keep] [--log <file>] [--list]
 *
 * --only runs those scenarios and the ones they start from. The work folder (in the OS temp
 * folder) is removed after a success unless --keep is given, and kept after a failure. The full
 * output of every command goes to the log: <work folder>/e2e.log, or the --log file. Exits 1 if
 * anything failed.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { readCatalog } from "../check-packages.ts";
import {
  assertIsolated,
  type Context,
  cleanEnv,
  createHome,
  describeCommand,
  Failure,
  logOnly,
  ROOT,
  runCleanups,
  runCommand,
  type Scenario,
  say,
  scenarioEnv,
  seconds,
  setLogFile,
  type ToolDirs,
  tail,
} from "./lib.ts";
import { prepareSource, type Source, uncommittedChanges } from "./publish.ts";
import { startRegistry } from "./registry.ts";
import { SCENARIOS } from "./scenarios/index.ts";

type Outcome = "PASSED" | "FAILED" | "SKIPPED";

interface Report {
  readonly name: string;
  readonly outcome: Outcome;
  readonly ms: number;
  readonly note: string;
}

const USAGE = `Usage: pnpm e2e [--only <scenario>[,<scenario>…]] [--keep] [--log <file>] [--list]

Scenarios: ${SCENARIOS.map((scenario) => scenario.name).join(", ")}`;

/** The scenarios to run: those named (with the ones they start from), or all, in order. */
export function selectScenarios(
  all: readonly Scenario[],
  only: readonly string[],
): readonly Scenario[] {
  if (only.length === 0) return all;
  const byName = new Map(all.map((scenario) => [scenario.name, scenario]));
  const wanted = new Set<string>();
  const add = (name: string) => {
    const scenario = byName.get(name);
    if (scenario === undefined) {
      throw new Failure(`Unknown scenario "${name}".\n\n${USAGE}`);
    }
    if (wanted.has(name)) return;
    wanted.add(name);
    for (const before of scenario.after ?? []) add(before);
  };
  for (const name of only) add(name);
  return all.filter((scenario) => wanted.has(scenario.name));
}

/**
 * The version of the n-th publish of a run. A prerelease of 0.0.1, not 0.0.0: `0.0.0-…` sorts
 * below 0.0.0, and `nx migrate` reads every version that is not above 0.0.0 as 0.0.0
 * (normalizeVersion in nx/src/command-line/migrate/version-utils), so it would not see an
 * update between two e2e versions.
 */
export function e2eVersion(run: string, n: number): string {
  return `0.0.1-e2e.${run}.${n}`;
}

/** The run's id: the time, as a number semver accepts in a prerelease (no leading zero). */
function runId(): string {
  return new Date().toISOString().replace(/[-:T]/g, "").replace(/\..*$/, "");
}

async function toolDirs(): Promise<ToolDirs> {
  const ask = async (command: string, args: string[]) => {
    const result = await runCommand(command, args, { cwd: ROOT, env: cleanEnv() });
    if (result.code !== 0) {
      throw new Failure(`\`${describeCommand(command, args)}\` failed:\n${tail(result.output)}`);
    }
    return result.output.trim().split("\n").at(-1) as string;
  };
  return {
    pnpmStore: await ask("pnpm", ["store", "path"]),
    uvCache: await ask("uv", ["cache", "dir"]),
    uvPythons: await ask("uv", ["python", "dir"]),
  };
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      only: { type: "string", multiple: true },
      keep: { type: "boolean", default: false },
      log: { type: "string" },
      list: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  if (values.list) {
    for (const scenario of SCENARIOS) {
      const needs = scenario.needs.length > 0 ? ` (needs ${scenario.needs.join(", ")})` : "";
      console.log(`${scenario.name}: ${scenario.description}${needs}`);
    }
    return 0;
  }
  const only = (values.only ?? []).flatMap((value) => value.split(",")).filter(Boolean);
  const selected = selectScenarios(SCENARIOS, only);

  const started = Date.now();
  const run = runId();
  // On a CI machine the OS temp folder (/tmp) is shared with other users, and `nx migrate`
  // refuses to install under it: use the runner's own temp folder when there is one.
  const work = mkdtempSync(path.join(process.env.RUNNER_TEMP || tmpdir(), "launchway-e2e-"));
  const logFile = path.resolve(values.log ?? path.join(work, "e2e.log"));
  setLogFile(logFile);
  say(`e2e: work folder ${work}`);
  say(`e2e: full log ${logFile}`);

  const dirty = await uncommittedChanges();
  if (dirty !== "") {
    say(
      `e2e: warning: these changes are not committed, so they are not published or tested:\n${dirty}`,
    );
  }

  const phases: Report[] = [];
  const reports: Report[] = [];
  let source: Source | undefined;
  let stopRegistry: (() => Promise<void>) | undefined;
  let setupFailed = false;

  const phase = async <T>(name: string, body: () => Promise<T>): Promise<T> => {
    say(`\n== ${name}`);
    const phaseStarted = Date.now();
    try {
      const result = await body();
      phases.push({ name, outcome: "PASSED", ms: Date.now() - phaseStarted, note: "" });
      return result;
    } catch (error) {
      phases.push({ name, outcome: "FAILED", ms: Date.now() - phaseStarted, note: "" });
      throw error;
    }
  };

  try {
    const tools = await toolDirs();
    const registry = await phase("Starting the local registry", () =>
      startRegistry(path.join(work, "registry")),
    );
    stopRegistry = registry.stop;
    say(`registry ${registry.url} (log ${registry.logFile})`);

    source = await phase("Checking out, installing and building HEAD", () =>
      prepareSource(path.join(work, "source")),
    );
    say(`commit ${source.commit}, ${source.packages.length} packages`);
    for (const [feature, reason] of source.missing) say(`feature ${feature} missing: ${reason}`);

    const version = e2eVersion(run, 1);
    const published = source;
    await phase(`Publishing ${source.packages.length} packages at ${version}`, () =>
      published.publish(registry, version),
    );

    const home = createHome(work);
    const env = scenarioEnv(registry.url, home, tools);
    assertIsolated(env, home, registry.url);
    const catalog = readCatalog(readFileSync(path.join(ROOT, "pnpm-workspace.yaml"), "utf8"));
    const packageManager = (
      JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
        packageManager: string;
      }
    ).packageManager;
    const shared = new Map<string, string>();

    for (const scenario of selected) {
      const missing = scenario.needs.filter((feature) => published.missing.has(feature));
      if (missing.length > 0) {
        const note = missing
          .map((feature) => `needs ${feature}: ${published.missing.get(feature)}`)
          .join("; ");
        reports.push({ name: scenario.name, outcome: "SKIPPED", ms: 0, note });
        say(`\n== ${scenario.name}: SKIPPED (${note})`);
        continue;
      }
      const notPassed = (scenario.after ?? []).filter(
        (name) => reports.find((report) => report.name === name)?.outcome !== "PASSED",
      );
      if (notPassed.length > 0) {
        const note = `starts from ${notPassed.join(", ")}, which did not pass`;
        reports.push({ name: scenario.name, outcome: "SKIPPED", ms: 0, note });
        say(`\n== ${scenario.name}: SKIPPED (${note})`);
        continue;
      }

      say(`\n== ${scenario.name}: ${scenario.description}`);
      const dir = path.join(work, "scenarios", scenario.name);
      mkdirSync(dir, { recursive: true });
      const scenarioStarted = Date.now();
      const ctx: Context = {
        registry: registry.url,
        version,
        packages: published.packages,
        dir,
        catalog,
        packageManager,
        shared,
        publish: async (n, overlay) => {
          const next = e2eVersion(run, n);
          const publishStarted = Date.now();
          await published.publish(registry, next, overlay);
          say(`  published ${next} in ${seconds(Date.now() - publishStarted)}`);
          return next;
        },
        run: async (command, args, options = {}) => {
          const commandEnv = { ...env, ...options.env };
          assertIsolated(commandEnv, home, registry.url);
          const result = await runCommand(command, args, {
            cwd: options.cwd ?? dir,
            env: commandEnv,
            timeout: options.timeout,
          });
          // A command that timed out never passed, whatever its exit code: util-linux `script`
          // exits 0 when the timeout's SIGTERM stops it.
          if (result.code !== 0 || result.timedOut) {
            throw new Failure(
              `\`${describeCommand(command, args)}\` ${
                result.timedOut ? "timed out" : `exited ${result.code ?? result.signal}`
              } (in ${options.cwd ?? dir}):\n${tail(result.output)}`,
            );
          }
          return result.output;
        },
        runFailing: async (expected, command, args, options = {}) => {
          const commandEnv = { ...env, ...options.env };
          assertIsolated(commandEnv, home, registry.url);
          const result = await runCommand(command, args, {
            cwd: options.cwd ?? dir,
            env: commandEnv,
            timeout: options.timeout,
          });
          const shown = describeCommand(command, args);
          if (result.code === 0 && !result.timedOut) {
            throw new Failure(
              `expected \`${shown}\` to fail, but it passed:\n${tail(result.output)}`,
            );
          }
          if (options.exitCode !== undefined && result.code !== options.exitCode) {
            throw new Failure(
              `expected \`${shown}\` to exit ${options.exitCode}, not ${result.code ?? result.signal}:\n${tail(result.output)}`,
            );
          }
          const matches =
            typeof expected === "string"
              ? result.output.includes(expected)
              : expected.test(result.output);
          if (!matches) {
            throw new Failure(
              `\`${shown}\` failed without ${String(expected)} in its output:\n${tail(result.output)}`,
            );
          }
          say(`  ok: fails with ${String(expected)}`);
          return result.output;
        },
        step: (text) => say(`  ${text}`),
      };
      try {
        await scenario.run(ctx);
        reports.push({
          name: scenario.name,
          outcome: "PASSED",
          ms: Date.now() - scenarioStarted,
          note: "",
        });
        say(`   PASSED in ${seconds(Date.now() - scenarioStarted)}`);
      } catch (error) {
        const message = error instanceof Failure ? error.message : String(error);
        logOnly(error instanceof Error && !(error instanceof Failure) ? String(error.stack) : "");
        reports.push({
          name: scenario.name,
          outcome: "FAILED",
          ms: Date.now() - scenarioStarted,
          note: message.split("\n")[0] as string,
        });
        say(`   FAILED: ${message}`);
      }
    }
  } catch (error) {
    setupFailed = true;
    const message = error instanceof Failure ? error.message : String(error);
    if (error instanceof Error && !(error instanceof Failure)) logOnly(String(error.stack));
    say(`\ne2e: setup failed: ${message}`);
  } finally {
    await stopRegistry?.();
    await source?.dispose();
  }

  const failed = setupFailed || reports.some((report) => report.outcome === "FAILED");
  say(`\n== Summary (${seconds(Date.now() - started)} in all)`);
  const width = Math.max(...[...phases, ...reports].map((report) => report.name.length));
  for (const report of phases) {
    say(`  ${report.name.padEnd(width)}  ${report.outcome.padEnd(7)}  ${seconds(report.ms)}`);
  }
  for (const report of reports) {
    const time = report.outcome === "SKIPPED" ? "" : seconds(report.ms);
    const note = report.note === "" ? "" : `  ${report.note}`;
    say(`  ${report.name.padEnd(width)}  ${report.outcome.padEnd(7)}  ${time.padEnd(7)}${note}`);
  }
  const count = (outcome: Outcome) => reports.filter((report) => report.outcome === outcome).length;
  say(
    `\n${count("PASSED")} passed, ${count("FAILED")} failed, ${count("SKIPPED")} skipped${setupFailed ? "; setup failed" : ""}.`,
  );

  if (failed || values.keep) {
    say(`The work folder is kept in ${work}.`);
  } else {
    if (values.log === undefined) console.log(`(The log is removed with the work folder.)`);
    rmSync(work, { recursive: true, force: true });
  }
  return failed ? 1 : 0;
}

if (import.meta.main) {
  main()
    .then((code) => {
      runCleanups();
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      console.error(error instanceof Failure ? error.message : error);
      runCleanups();
      process.exitCode = 1;
    });
}
