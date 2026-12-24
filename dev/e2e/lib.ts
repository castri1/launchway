/**
 * What the parts of `pnpm e2e` share: running commands (logged, killable), the isolated
 * environment every scenario command gets, and the scenario types.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

export const ROOT = path.resolve(import.meta.dirname, "..", "..");

/** Features a scenario can need, found in the commit that is published (see publish.ts). */
export type Feature = "create-launchway" | "preset" | "update";

export interface Scenario {
  readonly name: string;
  /** One line: what the scenario proves. */
  readonly description: string;
  /** Features that must be present in the published commit; if one is missing, it is skipped. */
  readonly needs: readonly Feature[];
  /** Scenarios that must have passed first (they are run first, also with --only). */
  readonly after?: readonly string[];
  run(ctx: Context): Promise<void>;
}

/** Overlay applied to the source before a publish: extra or changed files. */
export type Overlay = (sourceDir: string, version: string) => void;

export interface PublishedPackage {
  /** The folder in packages/. */
  readonly folder: string;
  readonly name: string;
  /** The bin names, from the published package.json. */
  readonly bins: readonly string[];
}

export interface Context {
  /** The local registry, with a trailing slash. */
  readonly registry: string;
  /** The version published before the scenarios run. */
  readonly version: string;
  /** The packages published at `version`. */
  readonly packages: readonly PublishedPackage[];
  /** The scenario's own empty folder. */
  readonly dir: string;
  /** This repository's catalog (pnpm-workspace.yaml): versions for the peers a test installs. */
  readonly catalog: ReadonlyMap<string, string>;
  /** The packageManager field of this repository, such as pnpm@12.30.1. */
  readonly packageManager: string;
  /** Values scenarios hand to later ones, such as the repository `create` made. */
  readonly shared: Map<string, string>;
  /** Publishes every package again at `0.0.1-e2e.<run>.<n>`, with an optional overlay. */
  publish(n: number, overlay?: Overlay): Promise<string>;
  /** Runs a command in the isolated environment; fails the scenario if it exits non-zero. */
  run(command: string, args: readonly string[], options?: RunOptions): Promise<string>;
  /** Runs a command that must fail, and checks its output contains `expected`. */
  runFailing(
    expected: string | RegExp,
    command: string,
    args: readonly string[],
    options?: RunOptions & { readonly exitCode?: number },
  ): Promise<string>;
  /** A line in the console and the log. */
  step(text: string): void;
}

export interface RunOptions {
  /** Defaults to the scenario's folder. */
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Milliseconds; defaults to 30 minutes. */
  readonly timeout?: number;
}

/** A scenario or setup step failed: the message says what and how to look further. */
export class Failure extends Error {}

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Failure(message);
}

// --- Log ---------------------------------------------------------------------------------------

let logFile: string | undefined;

export function setLogFile(file: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `pnpm e2e, ${new Date().toISOString()}\n`);
  logFile = file;
}

export function logOnly(text: string): void {
  if (logFile !== undefined) appendFileSync(logFile, text.endsWith("\n") ? text : `${text}\n`);
}

/** A line in the console and the log. */
export function say(text: string): void {
  console.log(text);
  logOnly(text);
}

export function seconds(ms: number): string {
  return ms < 60_000
    ? `${(ms / 1000).toFixed(1)}s`
    : `${Math.floor(ms / 60_000)}m${String(Math.round((ms % 60_000) / 1000)).padStart(2, "0")}s`;
}

// --- Cleanup -------------------------------------------------------------------------------------

/** Synchronous cleanups, run once on exit, on a signal or when the run ends. */
const cleanups: (() => void)[] = [];
let handlersInstalled = false;

export function onCleanup(cleanup: () => void): void {
  cleanups.push(cleanup);
  if (handlersInstalled) return;
  handlersInstalled = true;
  process.on("exit", runCleanups);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => {
      console.error(`\ne2e: ${signal}, stopping.`);
      runCleanups();
      process.exit(130);
    });
  }
}

export function runCleanups(): void {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop() as () => void;
    try {
      cleanup();
    } catch {
      // Best effort: the other cleanups still run.
    }
  }
}

/** A process as `ps` saw it: its PID and when it started, which together say it is the same one. */
export interface ProcessId {
  readonly pid: number;
  readonly started: string;
}

/** Every process from `ps`: PID, parent PID and start time (`lstart`, to the second). */
function processes(): { pid: number; parent: number; started: string }[] {
  const ps = spawnSync("ps", ["-A", "-o", "pid=,ppid=,lstart="], { encoding: "utf8" });
  if (ps.status !== 0) return [];
  return ps.stdout.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (match === null) return [];
    return [{ pid: Number(match[1]), parent: Number(match[2]), started: match[3] as string }];
  });
}

/**
 * The processes `pid` started, and the ones they started. That includes processes in a session
 * of their own, such as the ones in a pseudo-terminal (`script`, Nx's task terminals), which a
 * signal to the process group misses.
 */
export function descendants(pid: number): ProcessId[] {
  const all = processes();
  const children = new Map<number, ProcessId[]>();
  for (const { pid: child, parent, started } of all) {
    children.set(parent, [...(children.get(parent) ?? []), { pid: child, started }]);
  }
  const found: ProcessId[] = [];
  const queue = [pid];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const child of children.get(next) ?? []) {
      found.push(child);
      queue.push(child.pid);
    }
  }
  return found;
}

/**
 * Sends `signal` to each process that is still the one recorded: a PID that now belongs to a
 * process with another start time was reused, and is left alone.
 */
export function signalAll(recorded: readonly ProcessId[], signal: NodeJS.Signals): void {
  if (recorded.length === 0) return;
  const now = new Map(processes().map((p) => [p.pid, p.started]));
  for (const { pid, started } of recorded) {
    if (now.get(pid) !== started) continue;
    try {
      process.kill(pid, signal);
    } catch {
      // Already gone.
    }
  }
}

/**
 * Kills a child started with `detached: true` and everything it started: its process group, and
 * the descendants in other sessions. Returns those descendants, for a later SIGKILL.
 */
export function killGroup(child: ChildProcess, signal: NodeJS.Signals = "SIGKILL"): ProcessId[] {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return [];
  const tree = descendants(child.pid);
  try {
    process.kill(-child.pid, signal);
  } catch {
    // Already gone.
  }
  signalAll(tree, signal);
  return tree;
}

// --- Commands ------------------------------------------------------------------------------------

export interface Result {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  /** stdout and stderr, interleaved as they came. */
  readonly output: string;
  readonly ms: number;
  readonly timedOut: boolean;
}

/**
 * Runs a command in its own process group (so a timeout or a signal stops everything it
 * started), writing its output to the log. Never throws for a non-zero exit.
 */
export function runCommand(
  command: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeout?: number },
): Promise<Result> {
  const started = Date.now();
  logOnly(`\n$ ${[command, ...args].map(quote).join(" ")}\n  (in ${options.cwd})`);
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const cleanup = () => killGroup(child);
    onCleanup(cleanup);
    let output = "";
    const collect = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      output += text;
      logOnly(text);
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    let timedOut = false;
    const timer = setTimeout(
      () => {
        timedOut = true;
        const tree = killGroup(child, "SIGTERM");
        // Only the processes recorded now that are still the same ones (PID and start time).
        setTimeout(() => {
          killGroup(child);
          signalAll(tree, "SIGKILL");
        }, 5000).unref();
      },
      options.timeout ?? 30 * 60_000,
    );
    const finish = (code: number | null, signal: NodeJS.Signals | null, error?: Error) => {
      clearTimeout(timer);
      // Whatever the command left running in its group goes too.
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // Nothing left.
        }
      }
      const index = cleanups.indexOf(cleanup);
      if (index !== -1) cleanups.splice(index, 1);
      if (error) output += `\n${error.message}`;
      const ms = Date.now() - started;
      logOnly(`  -> ${error ? error.message : `exit ${code ?? signal}`} in ${seconds(ms)}`);
      resolve({ code, signal, output, ms, timedOut });
    };
    child.on("error", (error) => finish(null, null, error));
    child.on("close", (code, signal) => finish(code, signal));
  });
}

function quote(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`;
}

/** The last lines of a command's output, indented, for a failure message. */
export function tail(output: string, lines = 40): string {
  const all = output.trimEnd().split("\n");
  const shown = all.slice(-lines);
  return [
    ...(all.length > lines ? [`    … (${all.length - lines} earlier lines in the log)`] : []),
    ...shown.map((line) => `    ${line}`),
  ].join("\n");
}

export function describeCommand(command: string, args: readonly string[]): string {
  return [command, ...args].map(quote).join(" ");
}

// --- Environment ---------------------------------------------------------------------------------

/** The only AWS variables a scenario command may see, all pointing at nothing real. */
const ALLOWED_AWS = new Set([
  "AWS_CONFIG_FILE",
  "AWS_SHARED_CREDENTIALS_FILE",
  "AWS_EC2_METADATA_DISABLED",
  "AWS_ENDPOINT_URL",
]);

/** Variables that would carry a credential to npm, GitHub or AWS: never passed on. */
function isSecretCarrier(name: string): boolean {
  return (
    name.startsWith("AWS_") ||
    /^(NPM|NODE_AUTH|GITHUB|GH|GITLAB|ACTIONS_ID_TOKEN|ACTIONS_RUNTIME)_?TOKEN/i.test(name) ||
    /^ACTIONS_(ID_TOKEN|RUNTIME|CACHE)_/i.test(name) ||
    /_TOKEN$|_SECRET|PASSWORD/i.test(name)
  );
}

/**
 * The parent environment without credentials, npm and pnpm settings inherited from the script
 * that started us, or anything pointing at the real home's config: the base of every command.
 */
export function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined || isSecretCarrier(name)) continue;
    if (/^(npm_|pnpm_|PNPM_|INIT_CWD$|NODE_OPTIONS$|NX_)/.test(name)) continue;
    env[name] = value;
  }
  env.NX_DAEMON = "false";
  env.NX_NO_CLOUD = "true";
  return env;
}

export interface IsolatedHome {
  readonly home: string;
  readonly awsConfig: string;
  readonly awsCredentials: string;
  /**
   * The commands' temp folder (TMPDIR), closed to other users: `nx migrate` installs only into a
   * folder whose ancestors no other user can write to, which the shared /tmp of a Linux CI
   * machine is not.
   */
  readonly tmp: string;
}

/**
 * A fake home for the scenario commands: a git identity, a fake AWS config with profiles that
 * cannot sign in (no SSO token cache, no keys), and an empty credentials file.
 */
export function createHome(dir: string): IsolatedHome {
  const home = path.join(dir, "home");
  mkdirSync(path.join(home, ".aws"), { recursive: true });
  const tmp = path.join(dir, "tmp");
  mkdirSync(tmp, { mode: 0o700 });
  writeFileSync(
    path.join(home, ".gitconfig"),
    "[user]\n\tname = Launchway e2e\n\temail = e2e@example.net\n[init]\n\tdefaultBranch = main\n",
  );
  const awsConfig = path.join(home, ".aws", "config");
  writeFileSync(
    awsConfig,
    [
      "# Written by dev/e2e: fake profiles with fake account IDs. There is no SSO token cache and",
      "# no key, so nothing can sign in.",
      "[profile e2e-devops]",
      "sso_session = e2e",
      "sso_account_id = 111111111111",
      "sso_role_name = AdministratorAccess",
      "region = us-east-1",
      "",
      "[profile e2e-staging]",
      "sso_session = e2e",
      "sso_account_id = 222222222222",
      "sso_role_name = AdministratorAccess",
      "region = us-east-1",
      "",
      "[profile e2e-prod]",
      "sso_session = e2e",
      "sso_account_id = 333333333333",
      "sso_role_name = AdministratorAccess",
      "region = us-east-1",
      "",
      "[sso-session e2e]",
      "sso_start_url = https://e2e.invalid/start",
      "sso_region = us-east-1",
      "sso_registration_scopes = sso:account:access",
      "",
    ].join("\n"),
  );
  const awsCredentials = path.join(home, ".aws", "credentials");
  writeFileSync(awsCredentials, "");
  return { home, awsConfig, awsCredentials, tmp };
}

export interface ToolDirs {
  /** pnpm's content-addressable store, so installs reuse what this machine already has. */
  readonly pnpmStore: string;
  readonly uvCache: string;
  readonly uvPythons: string;
}

/**
 * The environment of every scenario command: the local registry, CI=true, the fake home and
 * AWS config, and an AWS endpoint that leads nowhere (127.0.0.1:9), so that even a call nobody
 * expected cannot reach AWS.
 */
export function scenarioEnv(
  registry: string,
  home: IsolatedHome,
  tools: ToolDirs,
): NodeJS.ProcessEnv {
  const env = cleanEnv();
  for (const name of Object.keys(env)) {
    if (name.startsWith("XDG_")) delete env[name];
  }
  return {
    ...env,
    CI: "true",
    HOME: home.home,
    USERPROFILE: home.home,
    TMPDIR: home.tmp,
    TMP: home.tmp,
    TEMP: home.tmp,
    GIT_CONFIG_GLOBAL: path.join(home.home, ".gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    // pnpm reads pnpm_config_*; npm and npx read npm_config_*.
    pnpm_config_registry: registry,
    npm_config_registry: registry,
    pnpm_config_store_dir: tools.pnpmStore,
    pnpm_config_update_notifier: "false",
    npm_config_update_notifier: "false",
    UV_CACHE_DIR: tools.uvCache,
    UV_PYTHON_INSTALL_DIR: tools.uvPythons,
    AWS_CONFIG_FILE: home.awsConfig,
    AWS_SHARED_CREDENTIALS_FILE: home.awsCredentials,
    AWS_EC2_METADATA_DISABLED: "true",
    AWS_ENDPOINT_URL: "http://127.0.0.1:9",
  };
}

/**
 * Refuses to run a command whose environment could reach a real AWS account or a real npm
 * registry: every AWS variable must be one of ours, pointing into the fake home.
 */
export function assertIsolated(env: NodeJS.ProcessEnv, home: IsolatedHome, registry: string): void {
  for (const name of Object.keys(env)) {
    // Every AWS_ variable but ours, and any token.
    if (isSecretCarrier(name) && !ALLOWED_AWS.has(name)) {
      throw new Failure(`e2e: refusing to run a command with ${name} set.`);
    }
  }
  if (env.AWS_CONFIG_FILE !== home.awsConfig) {
    throw new Failure("e2e: AWS_CONFIG_FILE must be the fake config.");
  }
  if (env.AWS_SHARED_CREDENTIALS_FILE !== home.awsCredentials) {
    throw new Failure("e2e: AWS_SHARED_CREDENTIALS_FILE must be the empty fake file.");
  }
  if (env.HOME !== home.home) throw new Failure("e2e: HOME must be the fake home.");
  if (env.npm_config_registry !== registry || env.pnpm_config_registry !== registry) {
    throw new Failure(
      "e2e: npm_config_registry and pnpm_config_registry must be the local registry.",
    );
  }
  assertLocalRegistry(registry);
}

/** Publishing or installing anywhere but a registry on this machine is refused. */
export function assertLocalRegistry(url: string): void {
  const { protocol, hostname } = new URL(url);
  if (protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(hostname)) {
    throw new Failure(`e2e: ${url} is not a local registry; refusing to use it.`);
  }
}
