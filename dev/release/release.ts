/**
 * `pnpm packages:release <command>`: the owner's release steps, one command each
 * (dev/release/README.md, decision 0009).
 *
 *   setup              one-time: checks that every package exists on npm and adds the trusted
 *                      publisher (publish.yml, environment `npm`) to each that lacks it
 *   prepare <version>  the version pull request: branch, `pnpm packages:version`, commit, push, PR
 *   tag                tags main's HEAD `v<version>` and pushes the tag, which starts publish.yml
 *   approve            approves the publish run waiting for the `npm` environment and watches it
 *   status [version]   each package's versions on npm, and whether a version has provenance
 *
 * `setup` changes npm (with 2FA): only a person runs it, in a terminal. `tag` and `approve` ask
 * before they act; without a terminal, or under an agent (`CLAUDECODE` set), they take
 * `--confirm v<version>` instead, the exact tag the owner said yes to (an agent passes it only
 * after the owner's explicit OK for that version in the conversation; AGENTS.md, hard rule 1).
 * Every check runs either way. Nothing here publishes: only publish.yml does, once the `npm`
 * environment's run is approved.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { CheckFailure, launchwayRepository } from "../private-values.ts";
import { refuseTag } from "./publish.ts";
import { lockstepVersion, readPackages, refuseVersion } from "./versions.ts";

const ROOT = path.resolve(import.meta.dirname, "..", "..");
/** The workflow and environment every trusted publisher names (publish.yml's publish job). */
export const WORKFLOW = "publish.yml";
export const ENVIRONMENT = "npm";
/** The check runs every commit of main gets (checks.yml and e2e.yml); a tag needs them green. */
export const REQUIRED_CHECKS: readonly string[] = ["checks", "secret-scan", "e2e"];

const USAGE = `Usage: pnpm packages:release <command>

  setup              One-time: checks that every package exists on npm, and adds the trusted
                     publisher (${WORKFLOW}, environment ${ENVIRONMENT}) to each package that lacks it.
  prepare <version>  Opens the version pull request (such as 0.1.0 or 0.2.0-rc.1).
  tag [--confirm v<version>]
                     After that pull request is merged: tags main v<version> and pushes the tag,
                     which starts the publish workflow. Nothing is published yet.
  approve [--confirm v<version>]
                     When the workflow waits for approval: shows it, asks, approves, follows it.
  status [version]   Each package's versions on npm, and whether <version> has provenance.

setup is for a person, in a terminal. tag and approve ask before they act; --confirm with the exact
tag answers yes instead (agents: only after the owner's explicit OK for that version).
See dev/release/README.md.`;

class ReleaseError extends Error {}

// ---------------------------------------------------------------------------------------------
// Pure parts (tested in release.test.ts)

/** One trusted publisher of a package, as `npm trust list <package> --json` prints it. */
export interface TrustConfig {
  readonly id?: string;
  readonly type?: string;
  readonly repository?: string;
  readonly file?: string;
  readonly environment?: string;
  readonly permissions?: readonly string[];
}

/**
 * Reads what `npm trust list --json` printed in a terminal: one JSON object per trusted publisher,
 * one after another (not an array), or none. Terminal noise around them (colours, spinners,
 * notices, npm's login prompt and its `{ "title", "url" }` block) is ignored; only objects with a
 * `type` are trusted publishers.
 */
export function parseTrustList(text: string): TrustConfig[] {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape sequences from a terminal.
  const clean = text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\r/g, "");
  const configs: TrustConfig[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  for (let i = 0; i < clean.length; i++) {
    const char = clean[i];
    if (depth === 0) {
      if (char === "{") {
        start = i;
        depth = 1;
      } else if (char === "}") {
        throw new ReleaseError(`Unexpected output from npm trust list:\n${clean}`);
      }
    } else if (inString) {
      if (char === "\\") i++;
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
    } else if (char === "{") {
      depth++;
    } else if (char === "}") {
      depth--;
      if (depth === 0) {
        let value: unknown;
        try {
          value = JSON.parse(clean.slice(start, i + 1));
        } catch {
          throw new ReleaseError(`Unexpected output from npm trust list:\n${clean}`);
        }
        if (typeof value === "object" && value !== null && "type" in value) {
          configs.push(value as TrustConfig);
        }
      }
    }
  }
  if (depth !== 0) throw new ReleaseError(`Unexpected output from npm trust list:\n${clean}`);
  return configs;
}

/** Whether one of `configs` lets `repository`'s publish.yml, in environment npm, publish directly. */
export function hasPublisher(configs: readonly TrustConfig[], repository: string): boolean {
  return configs.some(
    (config) =>
      config.type === "github" &&
      config.repository === repository &&
      config.file === WORKFLOW &&
      config.environment === ENVIRONMENT &&
      (config.permissions ?? []).includes("createPackage"),
  );
}

/** What `tag` sees before it tags. */
export interface TagState {
  readonly branch: string;
  readonly dirty: boolean;
  readonly head: string;
  readonly originMain: string;
  /** The packages' lockstep version, or why there is none. */
  readonly version: string | { readonly problem: string };
  readonly tagExists: boolean;
  /** The conclusion of each check run on HEAD, by name (undefined: not finished). */
  readonly checks: Readonly<Record<string, string | undefined>>;
}

/** Why main's HEAD cannot be tagged for a release; empty when it can. */
export function refuseTagging(state: TagState): string[] {
  const problems: string[] = [];
  if (state.branch !== "main")
    problems.push(`You are on ${state.branch}: run \`git switch main\`.`);
  if (state.dirty) problems.push("The working tree has changes: commit or stash them.");
  if (state.head !== state.originMain) {
    problems.push(
      `HEAD (${state.head.slice(0, 7)}) is not origin/main (${state.originMain.slice(0, 7)}): run \`git pull\`.`,
    );
  }
  if (typeof state.version !== "string") problems.push(state.version.problem);
  else if (state.tagExists) {
    problems.push(
      `v${state.version} already exists: that version was released (or tried). Release the next one with \`pnpm packages:release prepare <version>\`.`,
    );
  }
  for (const name of REQUIRED_CHECKS) {
    const conclusion = state.checks[name];
    if (conclusion !== "success") {
      problems.push(
        `CI check "${name}" on HEAD is ${conclusion ?? "not finished (or not started)"}; it must pass first.`,
      );
    }
  }
  return problems;
}

/**
 * Why `--confirm <given>` does not answer yes for `expected` (the tag about to be pushed or
 * approved), or undefined when it does: it must be exactly that tag.
 */
export function refuseConfirm(given: string, expected: string): string | undefined {
  if (given === expected) return undefined;
  return `--confirm ${given} does not match ${expected}, the tag this would act on: nothing done. Pass --confirm ${expected} only if that is the version the owner said yes to.`;
}

// ---------------------------------------------------------------------------------------------
// Commands

interface Result {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs a command and captures its output (npm may still ask for a one-time password on stdin). */
function capture(command: string, args: readonly string[]): Result {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["inherit", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    status: result.error === undefined ? result.status : null,
    stdout: result.stdout ?? "",
    stderr: `${result.stderr ?? ""}${result.error?.message ?? ""}`,
  };
}

/** Runs a command in this terminal; throws if it fails. */
function interactive(command: string, args: readonly string[]): void {
  const result = spawnSync(command, args, { cwd: ROOT, stdio: "inherit" });
  if (result.status !== 0) {
    throw new ReleaseError(
      `\`${command} ${args.join(" ")}\` failed (exit ${result.status ?? "error"}).`,
    );
  }
}

/** The command's stdout, trimmed; throws with its output if it fails. */
function output(command: string, args: readonly string[]): string {
  const result = capture(command, args);
  if (result.status !== 0) {
    throw new ReleaseError(
      `\`${command} ${args.join(" ")}\` failed (exit ${result.status ?? "error"}):\n${result.stderr.trim()}`,
    );
  }
  return result.stdout.trim();
}

/** Refuses unless a person runs this in a terminal. */
function personOnly(command: string): void {
  if (process.env.CLAUDECODE !== undefined || process.env.CLAUDE_CODE_ENTRYPOINT !== undefined) {
    throw new ReleaseError(
      command === "setup"
        ? "`setup` is for a person: it adds trusted publishers on npm, with 2FA. Ask the owner to run `pnpm packages:release setup` in their terminal."
        : `\`${command}\` under an agent needs --confirm v<version>, the exact tag the owner said yes to in this conversation. Without that OK, ask the owner.`,
    );
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new ReleaseError(`\`${command}\` asks before it acts: run it in a terminal.`);
  }
}

/**
 * Whether to go ahead with `command` on `tag`: `--confirm` (checked against the tag) answers yes;
 * otherwise a person in a terminal is asked.
 */
async function decide(
  command: string,
  tag: string,
  confirmed: string | undefined,
  question: string,
): Promise<boolean> {
  if (confirmed !== undefined) {
    const refused = refuseConfirm(confirmed, tag);
    if (refused !== undefined) throw new ReleaseError(refused);
    console.log(`${question} yes (--confirm ${confirmed})`);
    return true;
  }
  personOnly(command);
  return confirm(question);
}

async function confirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(`${question} [y/N] `);
    return ["y", "yes"].includes(answer.trim().toLowerCase());
  } finally {
    rl.close();
  }
}

/** The packages' one version; throws if they don't share one. */
function currentVersion(): string {
  const lockstep = lockstepVersion(ROOT);
  if ("problems" in lockstep) {
    throw new ReleaseError(
      `The packages do not share one version (decision 0007):\n${lockstep.problems.map((line) => `  ${line}`).join("\n")}`,
    );
  }
  return lockstep.version;
}

/** Whether `name` exists on npm, including a package whose only version is staged. */
function existsOnNpm(name: string, scopePackages: ReadonlySet<string>): boolean {
  if (name.startsWith("@")) return scopePackages.has(name);
  return capture("npm", ["view", name, "name"]).status === 0;
}

function scopePackagesOf(names: readonly string[]): Set<string> {
  const scopes = new Set(
    names.filter((name) => name.startsWith("@")).map((name) => name.split("/")[0] as string),
  );
  const found = new Set<string>();
  for (const scope of scopes) {
    const listed = capture("npm", ["access", "list", "packages", scope, "--json"]);
    if (listed.status !== 0) {
      throw new ReleaseError(
        `\`npm access list packages ${scope}\` failed:\n${listed.stderr.trim()}`,
      );
    }
    for (const name of Object.keys(JSON.parse(listed.stdout || "{}") as object)) found.add(name);
  }
  return found;
}

/**
 * Runs `npm <args>` in a pseudo-terminal (`script`) and returns what it printed. npm shows its
 * login step (2FA) only when stdin and stdout are a terminal, so a pipe would make it fail instead;
 * `script` keeps the terminal, shows everything to the person, and keeps a copy in a file.
 */
export function npmInTerminal(args: readonly string[]): string {
  const dir = mkdtempSync(path.join(tmpdir(), "launchway-npm-"));
  const file = path.join(dir, "output");
  try {
    const quoted = ["npm", ...args].map((arg) => `'${arg.replaceAll("'", "'\\''")}'`).join(" ");
    const scriptArgs =
      process.platform === "linux"
        ? ["--quiet", "--return", "--command", quoted, file]
        : ["-q", file, "npm", ...args];
    const result = spawnSync("script", scriptArgs, { cwd: ROOT, stdio: "inherit" });
    if (result.status !== 0) {
      throw new ReleaseError(
        `\`npm ${args.join(" ")}\` failed (exit ${result.status ?? "error"}).`,
      );
    }
    return readFileSync(file, "utf8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function trustedPublishers(name: string): TrustConfig[] {
  return parseTrustList(npmInTerminal(["trust", "list", name, "--json"]));
}

async function setup(): Promise<void> {
  personOnly("setup");
  const repository = launchwayRepository(ROOT);
  const user = output("npm", ["whoami"]);
  console.log(`npm: logged in as ${user}. GitHub repository: ${repository}.`);

  const visibility = output("gh", ["api", `repos/${repository}`, "--jq", ".visibility"]);
  if (visibility !== "public") {
    throw new ReleaseError(
      `${repository} is ${visibility}: npm records provenance only for public repositories.`,
    );
  }
  if (capture("gh", ["api", `repos/${repository}/environments/${ENVIRONMENT}`]).status !== 0) {
    throw new ReleaseError(
      `${repository} has no environment "${ENVIRONMENT}": create it first (dev/release/README.md, one-time setup).`,
    );
  }

  const names = readPackages(ROOT).map((pkg) => pkg.name);
  const scopePackages = scopePackagesOf(names);
  const missing = names.filter((name) => !existsOnNpm(name, scopePackages));
  if (missing.length > 0) {
    throw new ReleaseError(
      `These packages do not exist on npm yet, so they cannot get a trusted publisher:\n${missing.map((name) => `  ${name}`).join("\n")}\nCreate each with a staged placeholder (dev/release/README.md, one-time setup, step 4), then run setup again.`,
    );
  }

  console.log(
    `Reading the trusted publishers of ${names.length} packages. If npm asks you to log in, press ENTER and approve in the browser.`,
  );
  const toAdd: string[] = [];
  for (const name of names) {
    const ok = hasPublisher(trustedPublishers(name), repository);
    console.log(`  ${ok ? "ok     " : "missing"}  ${name}`);
    if (!ok) toAdd.push(name);
  }
  if (toAdd.length === 0) {
    console.log("Every package already trusts publish.yml. Nothing to do.");
    return;
  }

  console.log(
    `\nEach will trust ${repository}, workflow ${WORKFLOW}, environment ${ENVIRONMENT}, to publish directly.` +
      `\nnpm removes a trusted publisher that has not published within 48 hours: release the first version before then.`,
  );
  if (
    !(await confirm(
      `Add the trusted publisher to ${toAdd.length} package(s)? npm asks for 2FA on each.`,
    ))
  ) {
    console.log("Nothing changed.");
    return;
  }
  for (const name of toAdd) {
    console.log(`\n${name}:`);
    interactive("npm", [
      "trust",
      "github",
      name,
      "--file",
      WORKFLOW,
      "--repo",
      repository,
      "--env",
      ENVIRONMENT,
      "--allow-publish",
      "--yes",
    ]);
  }

  const still = toAdd.filter((name) => !hasPublisher(trustedPublishers(name), repository));
  if (still.length > 0) {
    throw new ReleaseError(
      `npm does not list the trusted publisher yet for:\n${still.map((n) => `  ${n}`).join("\n")}`,
    );
  }
  console.log(
    `\nDone: all ${names.length} packages trust ${WORKFLOW}. Next: \`pnpm packages:release prepare <version>\`, within 48 hours.`,
  );
}

function prepare(version: string): void {
  const repository = launchwayRepository(ROOT);
  const refused = refuseVersion(version, currentVersion());
  if (refused !== undefined) throw new ReleaseError(refused);
  if (output("git", ["status", "--porcelain"]) !== "") {
    throw new ReleaseError("The working tree has changes: commit or stash them first.");
  }
  interactive("git", ["fetch", "--quiet", "origin", "main"]);
  const branch = `release/v${version}`;
  interactive("git", ["switch", "--quiet", "-c", branch, "origin/main"]);
  interactive("node", ["dev/release/version.ts", version]);
  interactive("git", ["add", "--all"]);
  interactive("git", ["commit", "--quiet", "-m", `Release ${version}`]);
  interactive("git", ["push", "--quiet", "--set-upstream", "origin", branch]);
  interactive("gh", [
    "pr",
    "create",
    "--repo",
    repository,
    "--base",
    "main",
    "--head",
    branch,
    "--title",
    `Release ${version}`,
    "--body",
    `Sets every package to ${version} (\`pnpm packages:version ${version}\`).\n\nAfter merging: \`git switch main && git pull\`, then \`pnpm packages:release tag\`, then \`pnpm packages:release approve\` (dev/release/README.md).`,
  ]);
  console.log(
    "\nNext: let CI pass and merge the pull request, then `git switch main && git pull` and `pnpm packages:release tag`.",
  );
}

function checkConclusions(repository: string, sha: string): Record<string, string | undefined> {
  const runs = JSON.parse(
    output("gh", [
      "api",
      `repos/${repository}/commits/${sha}/check-runs?per_page=100`,
      "--jq",
      "[.check_runs[] | {name, conclusion}]",
    ]),
  ) as { name: string; conclusion: string | null }[];
  const conclusions: Record<string, string | undefined> = {};
  for (const run of runs) conclusions[run.name] = run.conclusion ?? undefined;
  return conclusions;
}

async function tag(confirmed: string | undefined): Promise<void> {
  if (confirmed === undefined) personOnly("tag");
  const repository = launchwayRepository(ROOT);
  interactive("git", ["fetch", "--quiet", "origin", "main"]);
  const head = output("git", ["rev-parse", "HEAD"]);
  const lockstep = lockstepVersion(ROOT);
  const version =
    "problems" in lockstep
      ? { problem: `The packages do not share one version:\n${lockstep.problems.join("\n")}` }
      : lockstep.version;
  const name = typeof version === "string" ? `v${version}` : undefined;
  const tagExists =
    name !== undefined &&
    (capture("git", ["rev-parse", "--quiet", "--verify", `refs/tags/${name}`]).status === 0 ||
      output("git", ["ls-remote", "--tags", "origin", `refs/tags/${name}`]) !== "");
  const problems = refuseTagging({
    branch: output("git", ["branch", "--show-current"]),
    dirty: output("git", ["status", "--porcelain"]) !== "",
    head,
    originMain: output("git", ["rev-parse", "origin/main"]),
    version,
    tagExists,
    checks: checkConclusions(repository, head),
  });
  const refused = name === undefined ? undefined : refuseTag(ROOT, name);
  if (refused !== undefined) problems.push(refused);
  if (problems.length > 0 || name === undefined) {
    throw new ReleaseError(`Not tagging:\n${problems.map((line) => `  - ${line}`).join("\n")}`);
  }

  const subject = output("git", ["log", "-1", "--format=%s", head]);
  console.log(`Tag ${name} on ${head.slice(0, 7)} "${subject}" (main, CI green).`);
  console.log(
    `Pushing it starts ${WORKFLOW}: checks, e2e, pack and scan, then it waits for approval. Nothing is published before the approval.`,
  );
  if (!(await decide("tag", name, confirmed, `Create and push ${name}?`))) {
    console.log("Nothing changed.");
    return;
  }
  interactive("git", [
    "tag",
    "--annotate",
    name,
    "--message",
    `Launchway ${version as string}`,
    head,
  ]);
  interactive("git", ["push", "--quiet", "origin", `refs/tags/${name}`]);

  let url = "";
  for (let attempt = 0; attempt < 10 && url === ""; attempt++) {
    spawnSync("sleep", ["3"]);
    url = output("gh", [
      "run",
      "list",
      "--repo",
      repository,
      "--workflow",
      WORKFLOW,
      "--branch",
      name,
      "--limit",
      "1",
      "--json",
      "url",
      "--jq",
      '.[0].url // ""',
    ]);
  }
  console.log(
    `\nPushed ${name}. The publish workflow: ${url || `https://github.com/${repository}/actions/workflows/${WORKFLOW}`}`,
  );
  console.log(
    `When verify and scan have passed (about as long as CI), run \`pnpm packages:release approve\` (or approve the run on GitHub).`,
  );
}

interface WaitingRun {
  readonly databaseId: number;
  readonly headBranch: string;
  readonly headSha: string;
  readonly url: string;
}

async function approve(confirmed: string | undefined): Promise<void> {
  if (confirmed === undefined) personOnly("approve");
  const repository = launchwayRepository(ROOT);
  const waiting = JSON.parse(
    output("gh", [
      "run",
      "list",
      "--repo",
      repository,
      "--workflow",
      WORKFLOW,
      "--status",
      "waiting",
      "--json",
      "databaseId,headBranch,headSha,url",
    ]),
  ) as WaitingRun[];
  if (waiting.length !== 1) {
    const latest = output("gh", [
      "run",
      "list",
      "--repo",
      repository,
      "--workflow",
      WORKFLOW,
      "--limit",
      "3",
    ]);
    throw new ReleaseError(
      `${waiting.length === 0 ? "No publish run is waiting for approval" : `${waiting.length} publish runs are waiting; approve on GitHub instead`}.\nLatest publish runs:\n${latest || "  none"}`,
    );
  }
  const run = waiting[0] as WaitingRun;
  const jobs = JSON.parse(
    output("gh", [
      "run",
      "view",
      String(run.databaseId),
      "--repo",
      repository,
      "--json",
      "jobs",
      "--jq",
      "[.jobs[] | {name, conclusion}]",
    ]),
  ) as { name: string; conclusion: string }[];
  for (const job of ["verify", "scan"]) {
    const conclusion = jobs.find((entry) => entry.name === job)?.conclusion;
    if (conclusion !== "success") {
      throw new ReleaseError(
        `Job ${job} of ${run.url} is ${conclusion || "not finished"}: not approving.`,
      );
    }
  }
  const pending = JSON.parse(
    output("gh", ["api", `repos/${repository}/actions/runs/${run.databaseId}/pending_deployments`]),
  ) as { environment: { id: number; name: string }; current_user_can_approve: boolean }[];
  const npm = pending.find((entry) => entry.environment.name === ENVIRONMENT);
  if (npm === undefined || !npm.current_user_can_approve) {
    throw new ReleaseError(
      `${run.url} is not waiting for environment ${ENVIRONMENT}, or you cannot approve it.`,
    );
  }

  const version = run.headBranch.replace(/^v/, "");
  const names = readPackages(ROOT).map((pkg) => pkg.name);
  console.log(`Publish run for ${run.headBranch} (commit ${run.headSha.slice(0, 7)}): ${run.url}`);
  console.log(`verify and scan passed. It will publish ${names.length} packages at ${version}:`);
  for (const name of names) console.log(`  ${name}@${version}`);
  console.log("A published version can never be changed or published again.");
  if (
    !(await decide(
      "approve",
      run.headBranch,
      confirmed,
      `Approve publishing ${run.headBranch} to npm?`,
    ))
  ) {
    console.log("Not approved. The run keeps waiting (GitHub cancels it after 30 days).");
    return;
  }
  interactive("gh", [
    "api",
    "--silent",
    "--method",
    "POST",
    `repos/${repository}/actions/runs/${run.databaseId}/pending_deployments`,
    "-F",
    `environment_ids[]=${npm.environment.id}`,
    "-f",
    "state=approved",
    "-f",
    "comment=Approved with pnpm packages:release approve",
  ]);
  console.log("Approved. Following the publish job…");
  const conclusion = follow(repository, run.databaseId);
  console.log("");
  status(version);
  if (conclusion !== "success") {
    throw new ReleaseError(
      `The publish run failed: ${run.url}. Fix the cause (often a trusted publisher's settings) and use "Re-run failed jobs"; versions already published are skipped.`,
    );
  }
}

/** Polls a run until it completes (at most 45 minutes), printing each change; its conclusion. */
function follow(repository: string, id: number): string {
  let last = "";
  for (let waited = 0; waited < 45 * 60; waited += 15) {
    const run = JSON.parse(
      output("gh", [
        "run",
        "view",
        String(id),
        "--repo",
        repository,
        "--json",
        "status,conclusion,jobs",
      ]),
    ) as {
      status: string;
      conclusion: string;
      jobs: { name: string; status: string; conclusion: string }[];
    };
    const line = run.jobs.map((job) => `${job.name}: ${job.conclusion || job.status}`).join(", ");
    if (line !== last) console.log(`  ${line}`);
    last = line;
    if (run.status === "completed") return run.conclusion;
    spawnSync("sleep", ["15"]);
  }
  return "still running after 45 minutes";
}

function status(version?: string): void {
  const wanted = version ?? currentVersion();
  console.log(`Packages on npm (looking for ${wanted}):`);
  for (const { name } of readPackages(ROOT)) {
    const viewed = capture("npm", ["view", name, "versions", "dist-tags", "--json"]);
    if (viewed.status !== 0) {
      console.log(`  ${name}: nothing public yet`);
      continue;
    }
    const info = JSON.parse(viewed.stdout) as {
      versions?: string[] | string;
      "dist-tags"?: Record<string, string>;
    };
    const versions = Array.isArray(info.versions) ? info.versions : [info.versions ?? ""];
    const tags = Object.entries(info["dist-tags"] ?? {})
      .map(([tagName, value]) => `${tagName}=${value}`)
      .join(" ");
    let found = "not published";
    if (versions.includes(wanted)) {
      const attestations = capture("npm", [
        "view",
        `${name}@${wanted}`,
        "dist.attestations",
        "--json",
      ]);
      found =
        attestations.status === 0 && attestations.stdout.trim() !== ""
          ? "published, with provenance"
          : "published, NO provenance";
    }
    console.log(`  ${name}: ${wanted} ${found} (${tags})`);
  }
}

/** `[]` → undefined, `["--confirm", "<tag>"]` → the tag; anything else → null (usage error). */
function confirmArgs(rest: readonly string[]): string | undefined | null {
  if (rest.length === 0) return undefined;
  if (rest.length === 2 && rest[0] === "--confirm" && /^v\d/.test(rest[1] as string))
    return rest[1] as string;
  return null;
}

async function main(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  try {
    if (command === "setup" && rest.length === 0) await setup();
    else if (command === "prepare" && rest.length === 1 && !(rest[0] as string).startsWith("-"))
      prepare(rest[0] as string);
    else if ((command === "tag" || command === "approve") && confirmArgs(rest) !== null) {
      const confirmed = confirmArgs(rest) ?? undefined;
      if (command === "tag") await tag(confirmed);
      else await approve(confirmed);
    } else if (command === "status" && rest.length <= 1) status(rest[0]);
    else if (command === "--help" || command === "-h") console.log(USAGE);
    else {
      console.error(USAGE);
      return 2;
    }
    return 0;
  } catch (error) {
    if (!(error instanceof ReleaseError) && !(error instanceof CheckFailure)) throw error;
    console.error(`packages:release: ${error.message}`);
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
