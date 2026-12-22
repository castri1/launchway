/**
 * A local npm registry for `pnpm e2e`: Verdaccio (a pinned devDependency) with
 * dev/e2e/verdaccio.yaml, on 127.0.0.1, storing everything in a new folder. Launchway's packages
 * exist only there; everything else is read from npmjs through it.
 *
 * Only this run can publish to it, and the run talks only to its own Verdaccio:
 * - Verdaccio listens on a port the OS chooses and reports it to us over IPC
 *   (verdaccio-server.ts), so no other program can hold that port.
 * - Publishing needs a login. One user, with a random password, is written to the htpasswd
 *   file before Verdaccio starts, and the config forbids registering others. We log in, check
 *   with `/-/whoami` that the answer comes from the instance holding that password, and give the
 *   token only to the publish step, in an .npmrc in the registry's temporary folder (mode 0600).
 *   The password and the token are never logged or written to the repository.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { assertLocalRegistry, cleanEnv, Failure, killGroup, onCleanup, tail } from "./lib.ts";

const USER = "e2e-publisher";

export interface Registry {
  /** Such as http://127.0.0.1:49152/ (with the trailing slash npm uses). */
  readonly url: string;
  /** Verdaccio's own log. */
  readonly logFile: string;
  /**
   * The environment that lets pnpm publish: it points pnpm at an .npmrc holding the token.
   * Give it only to the publish step.
   */
  readonly publishEnv: Readonly<Record<string, string>>;
  /** Stops Verdaccio and everything it started. Safe to call more than once. */
  stop(): Promise<void>;
}

/**
 * An htpasswd line for `user`. {SHA} is one of the hashes Verdaccio's htpasswd plugin reads
 * without extra packages; a fast hash is enough here because the password is 32 random bytes,
 * used for one run, in a file only we can read.
 */
export function htpasswdLine(user: string, password: string): string {
  return `${user}:{SHA}${createHash("sha1").update(password, "utf8").digest("base64")}:e2e\n`;
}

/** Waits for the port the child reports, or fails if it exits or takes too long. */
function waitForPort(child: ChildProcess, timeoutMs: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`no port reported within ${timeoutMs / 1000}s`)),
      timeoutMs,
    );
    child.once("message", (message: unknown) => {
      clearTimeout(timer);
      const port = (message as { port?: unknown } | null)?.port;
      if (typeof port === "number" && port > 0) resolve(port);
      else reject(new Error(`unexpected message ${JSON.stringify(message)}`));
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`exited (${code ?? signal}) before listening`));
    });
  });
}

/** Starts Verdaccio in `dir` (created if missing) and waits until it answers to our login. */
export async function startRegistry(dir: string, timeoutMs = 60_000): Promise<Registry> {
  mkdirSync(dir, { recursive: true });
  // The config's paths (./storage, ./htpasswd) are relative to the config file: a copy in `dir`
  // keeps everything there.
  const config = path.join(dir, "config.yaml");
  copyFileSync(path.join(import.meta.dirname, "verdaccio.yaml"), config);
  const password = randomBytes(32).toString("base64url");
  writeFileSync(path.join(dir, "htpasswd"), htpasswdLine(USER, password), { mode: 0o600 });
  const logFile = path.join(dir, "verdaccio.log");
  const log = openSync(logFile, "a");

  const child = spawn(
    process.execPath,
    [path.join(import.meta.dirname, "verdaccio-server.ts"), config],
    {
      cwd: dir,
      env: cleanEnv(),
      // Its own process group: stop() kills Verdaccio and anything it started.
      detached: true,
      stdio: ["ignore", log, log, "ipc"],
    },
  );
  let exited = false;
  const exitedPromise = new Promise<void>((resolve) => {
    child.on("exit", () => {
      exited = true;
      resolve();
    });
  });
  onCleanup(() => killGroup(child));

  const stop = async () => {
    if (exited) return;
    killGroup(child, "SIGTERM");
    const timer = setTimeout(() => killGroup(child), 5000);
    await exitedPromise;
    clearTimeout(timer);
    killGroup(child);
  };
  const fail = async (what: string): Promise<never> => {
    await stop();
    throw new Failure(
      `Verdaccio ${what}. Its log (${logFile}):\n${tail(readFileSync(logFile, "utf8"))}`,
    );
  };

  let port: number;
  try {
    port = await waitForPort(child, timeoutMs);
  } catch (error) {
    return fail(`did not start: ${(error as Error).message}`);
  }
  const url = `http://127.0.0.1:${port}/`;
  assertLocalRegistry(url);

  // Log in as the one user; only the instance with our htpasswd file accepts the password.
  let token: string | undefined;
  try {
    const response = await fetch(`${url}-/user/org.couchdb.user:${USER}`, {
      method: "PUT",
      // As `npm login` does: Verdaccio logs an existing user in only with Basic credentials.
      headers: {
        "content-type": "application/json",
        authorization: `Basic ${Buffer.from(`${USER}:${password}`).toString("base64")}`,
      },
      body: JSON.stringify({ name: USER, password }),
      signal: AbortSignal.timeout(10_000),
    });
    token = ((await response.json()) as { token?: string }).token;
    if (!response.ok || typeof token !== "string" || token === "") {
      return fail(`refused the login (HTTP ${response.status})`);
    }
    const whoami = await fetch(`${url}-/whoami`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    });
    const { username } = (await whoami.json()) as { username?: string };
    if (!whoami.ok || username !== USER) {
      return fail(`did not recognise its own token (/-/whoami answered ${whoami.status})`);
    }
  } catch (error) {
    return fail(`did not answer at ${url}: ${(error as Error).message}`);
  }
  if (exited) return fail("exited after starting");

  // The token, for pnpm publish only: an .npmrc outside the repository, readable only by us.
  const npmrc = path.join(dir, "publish.npmrc");
  writeFileSync(npmrc, `//127.0.0.1:${port}/:_authToken=${token}\n`, { mode: 0o600 });
  const publishEnv = { pnpm_config_userconfig: npmrc, npm_config_userconfig: npmrc };

  return { url, logFile, publishEnv, stop };
}
