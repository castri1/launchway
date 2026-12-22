/**
 * `node dev/try-update.ts [--keep]`: proves `launchway update` end to end, against packages
 * published to a throwaway local registry. Nothing is published anywhere else, and the
 * repository is not changed (only the packages' dist/ folders are rebuilt).
 *
 * 1. Builds and packs every package in packages/ (as `pnpm check:packages` does).
 * 2. Starts Verdaccio (installed into the temporary folder; storage and config there too; no
 *    uplinks: it serves only @launchway/*) on a free port of 127.0.0.1.
 * 3. Publishes every package at 0.0.1-try.1, then at 0.0.1-try.2 with a fixture migration added
 *    to @launchway/nx's migrations.json (it uses the helpers in src/migrations/helpers.ts to
 *    write .launchway/try-update.txt, to add a row to AGENTS.md's Commands table, and to return
 *    a manual step for a heading that does not exist). The fixture is never part of a package
 *    in this repository.
 * 4. Creates a minimal Nx workspace with the packages as `catalog:` devDependencies at
 *    0.0.1-try.1 and `@launchway:registry` pointing at Verdaccio, installs it and commits.
 * 5. `launchway update --to 0.0.1-try.2 --dry-run`: the working tree stays clean.
 * 6. `launchway update --to 0.0.1-try.2 --yes`: every catalog entry and the lockfile raised,
 *    the fixture migration applied, its manual step printed, migrations.json gone.
 * 7. `launchway update` again, after committing (the latest version, from the registry):
 *    "already up to date", nothing changed.
 * 8. Stops Verdaccio and removes the temporary folder (kept with --keep, or after a failure).
 *
 * It needs the npm registry for Verdaccio and the packages' dependencies (or pnpm's store with
 * them). It takes a minute or two.
 */
import { type ChildProcess, type SpawnSyncReturns, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { readCatalog } from "../packages/nx/src/shared/catalog.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const NAME = "try-update";
/** The catalog's Verdaccio (the one `pnpm e2e` uses), which pnpm's minimumReleaseAge already allows. */
const VERDACCIO_VERSION = verdaccioVersion();
const FROM = "0.0.1-try.1";
const TO = "0.0.1-try.2";
const FIXTURE_ROW =
  "| `pnpm launchway update` | Brings a new Launchway version into the repository |";

class TryFailure extends Error {}

const log = (text: string) => console.log(`${NAME}: ${text}`);

function run(
  command: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv = {},
): SpawnSyncReturns<string> {
  return spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
    maxBuffer: 64 * 1024 * 1024,
  });
}

function mustRun(
  command: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv = {},
): string {
  const result = run(command, args, cwd, env);
  if (result.error !== undefined || result.status !== 0) {
    throw new TryFailure(
      `\`${[command, ...args].join(" ")}\` failed in ${cwd} (${
        result.error?.message ?? `exit code ${result.status}`
      }):\n${`${result.stdout ?? ""}${result.stderr ?? ""}`.trim()}`,
    );
  }
  return result.stdout;
}

const failures: string[] = [];
function expectThat(condition: boolean, what: string): void {
  if (condition) log(`ok: ${what}`);
  else {
    failures.push(what);
    console.error(`${NAME}: FAILED: ${what}`);
  }
}

interface Package {
  readonly folder: string;
  readonly name: string;
  /** The unpacked tarball, as `pnpm pack` made it (publishConfig applied). */
  unpacked?: string;
}

function findPackages(): Package[] {
  return readdirSync(path.join(ROOT, "packages"), { withFileTypes: true })
    .filter((entry) => existsSync(path.join(ROOT, "packages", entry.name, "package.json")))
    .map((entry) => {
      const manifest = JSON.parse(
        readFileSync(path.join(ROOT, "packages", entry.name, "package.json"), "utf8"),
      ) as { name: string };
      return { folder: entry.name, name: manifest.name };
    })
    .filter((pkg) => pkg.name.startsWith("@launchway/"))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function buildAndPack(packages: Package[], work: string): void {
  log(`building and packing ${packages.length} packages`);
  mustRun(
    "pnpm",
    [
      "exec",
      "nx",
      "run-many",
      "-t",
      "build",
      "-p",
      packages.map((pkg) => pkg.name).join(","),
      "--outputStyle=static-failures-only",
    ],
    ROOT,
    // No Nx daemon left running after the script.
    { NX_DAEMON: "false" },
  );
  const tarballs = path.join(work, "tarballs");
  mkdirSync(tarballs, { recursive: true });
  for (const pkg of packages) {
    const output = mustRun(
      "pnpm",
      ["pack", "--pack-destination", tarballs, "--json"],
      path.join(ROOT, "packages", pkg.folder),
    );
    const tarball = (JSON.parse(output) as { filename: string }).filename;
    const to = path.join(work, "unpacked", pkg.folder);
    mkdirSync(to, { recursive: true });
    mustRun("tar", ["-xzf", tarball, "-C", to], work);
    pkg.unpacked = path.join(to, "package");
  }
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

interface Registry {
  readonly url: string;
  readonly process: ChildProcess;
  /** An npmrc with the token for publishing, outside every repository. */
  readonly userconfig: string;
}

function verdaccioVersion(): string {
  const catalog = readCatalog(readFileSync(path.join(ROOT, "pnpm-workspace.yaml"), "utf8"));
  const version = catalog.get("verdaccio");
  if (version === undefined)
    throw new Error("pnpm-workspace.yaml's catalog has no verdaccio entry.");
  return version;
}

async function startVerdaccio(work: string): Promise<Registry> {
  const dir = path.join(work, "verdaccio");
  const install = path.join(dir, "install");
  mkdirSync(install, { recursive: true });
  writeFileSync(path.join(install, "package.json"), '{ "private": true }\n');
  log(`installing verdaccio@${VERDACCIO_VERSION} into the temporary folder`);
  mustRun("pnpm", ["add", `verdaccio@${VERDACCIO_VERSION}`, "--reporter=silent"], install);

  const port = await freePort();
  const url = `http://127.0.0.1:${port}/`;
  const config = path.join(dir, "config.yaml");
  writeFileSync(
    config,
    [
      `storage: ${path.join(dir, "storage")}`,
      "auth:",
      "  htpasswd:",
      `    file: ${path.join(dir, "htpasswd")}`,
      "    # One user, created by this script: registration closes after it.",
      "    max_users: 1",
      "# No uplinks: the registry serves only the packages published to it.",
      "uplinks: {}",
      "packages:",
      "  '@launchway/*':",
      "    access: $all",
      "    publish: $authenticated",
      "  '**':",
      "    access: $all",
      "web:",
      "  enable: false",
      "log:",
      "  type: stdout",
      "  format: pretty",
      "  level: warn",
      "",
    ].join("\n"),
  );
  const bin = path.join(install, "node_modules", "verdaccio", "bin", "verdaccio");
  const child = spawn(
    process.execPath,
    [bin, "--config", config, "--listen", `127.0.0.1:${port}`],
    {
      cwd: dir,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  const registry = { url, process: child, userconfig: path.join(dir, "publish.npmrc") };
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(`${url}-/ping`);
      if (response.ok) break;
    } catch {
      // not listening yet
    }
    if (attempt > 150 || child.exitCode !== null) {
      stopVerdaccio(registry);
      throw new TryFailure(`Verdaccio did not start on ${url}:\n${output}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  log(`Verdaccio ${VERDACCIO_VERSION} listens on ${url} (pid ${child.pid})`);

  // A user for publishing: a throwaway account with a random password, on a throwaway registry.
  // max_users: 1 closes registration after it. The token goes only into an npmrc in the
  // temporary folder, which only the publish step reads; it is never printed.
  const response = await fetch(`${url}-/user/org.couchdb.user:try-update`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "try-update", password: randomBytes(24).toString("hex") }),
  });
  const body = (await response.json().catch(() => ({}))) as { token?: string };
  if (!response.ok || body.token === undefined) {
    stopVerdaccio(registry);
    throw new TryFailure(`Could not create a user on Verdaccio (HTTP ${response.status}).`);
  }
  // Another process could have taken the port between choosing it and Verdaccio starting: the
  // server must be our child, still running, and know the user it just created.
  const whoami = await fetch(`${url}-/whoami`, {
    headers: { authorization: `Bearer ${body.token}` },
  });
  const user = (await whoami.json().catch(() => ({}))) as { username?: string };
  if (child.exitCode !== null || child.signalCode !== null || user.username !== "try-update") {
    stopVerdaccio(registry);
    throw new TryFailure(
      `The registry on ${url} is not the Verdaccio this script started (it exited, or another process answers on the port). Run the script again.`,
    );
  }
  const host = url.replace(/^http:/, "");
  writeFileSync(registry.userconfig, `${host}:_authToken=${body.token}\n`, { mode: 0o600 });
  return registry;
}

function stopVerdaccio(registry: Registry): void {
  if (registry.process.exitCode === null && registry.process.signalCode === null) {
    registry.process.kill("SIGTERM");
  }
}

async function waitForExit(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, 5000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** The fixture migration, in compiled form, beside the helpers it uses. */
const FIXTURE_MIGRATION = `// The try-update fixture (dev/try-update.ts): never part of a package in the repository.
import { ensureFile, ensureTableRow, manualSteps } from "../helpers.js";

export default function tryUpdate(tree) {
  return manualSteps(
    ensureFile(tree, ".launchway/try-update.txt", "Written by the try-update fixture migration.\\n"),
    ensureTableRow(tree, "AGENTS.md", "Commands", ${JSON.stringify(FIXTURE_ROW)}),
    ensureTableRow(tree, "AGENTS.md", "Tools", "| \`launchway\` | Launchway's command |"),
  );
}
`;

/** Publishes every package at `version`, with the fixture migration when `fixture` is set. */
function publish(
  packages: Package[],
  version: string,
  fixture: boolean,
  work: string,
  registry: Registry,
): void {
  log(
    `publishing ${packages.length} packages at ${version}${fixture ? " with the fixture migration" : ""}`,
  );
  for (const pkg of packages) {
    const dir = path.join(work, "publish", version, pkg.folder);
    cpSync(pkg.unpacked as string, dir, { recursive: true });
    const manifestFile = path.join(dir, "package.json");
    const manifest = JSON.parse(readFileSync(manifestFile, "utf8")) as Record<string, unknown>;
    manifest.version = version;
    for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
      const dependencies = manifest[field] as Record<string, string> | undefined;
      for (const name of Object.keys(dependencies ?? {})) {
        if (name.startsWith("@launchway/") && dependencies) dependencies[name] = version;
      }
    }
    writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
    if (fixture && pkg.name === "@launchway/nx") {
      const migrations = {
        generators: {
          "try-update": {
            version,
            description:
              "Fixture: writes .launchway/try-update.txt and lists launchway update in AGENTS.md",
            implementation: "./dist/migrations/try-update/try-update",
          },
        },
        packageJsonUpdates: {},
      };
      writeFileSync(path.join(dir, "migrations.json"), `${JSON.stringify(migrations, null, 2)}\n`);
      mkdirSync(path.join(dir, "dist", "migrations", "try-update"), { recursive: true });
      writeFileSync(
        path.join(dir, "dist", "migrations", "try-update", "try-update.js"),
        FIXTURE_MIGRATION,
      );
    }
    mustRun(
      "pnpm",
      [
        "publish",
        "--registry",
        registry.url,
        "--no-git-checks",
        "--ignore-scripts",
        "--tag",
        "latest",
      ],
      dir,
      { npm_config_userconfig: registry.userconfig },
    );
  }
}

const AGENTS = `# AGENTS.md

## Commands

| Command | What it does |
|---|---|
| \`pnpm check\` | Everything |
`;

/** A minimal repository created with Launchway: the packages in its catalog at FROM. */
function createRepository(packages: Package[], work: string, registry: Registry): string {
  const repo = path.join(work, "repo");
  mkdirSync(repo, { recursive: true });
  const catalog = readCatalog(readFileSync(path.join(ROOT, "pnpm-workspace.yaml"), "utf8"));
  const others = ["@nx/devkit", "aws-cdk-lib", "constructs", "nx"];
  const { packageManager } = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
    packageManager: string;
  };
  const devDependencies: Record<string, string> = {};
  for (const name of [...packages.map((pkg) => pkg.name), ...others])
    devDependencies[name] = "catalog:";
  writeFileSync(
    path.join(repo, "package.json"),
    `${JSON.stringify({ name: "try-update", private: true, type: "module", packageManager, devDependencies }, null, 2)}\n`,
  );
  const entries = [
    ...packages.map((pkg) => `  "${pkg.name}": ${FROM}`),
    ...others.map((name) => {
      const version = catalog.get(name);
      if (version === undefined)
        throw new TryFailure(`pnpm-workspace.yaml has no catalog entry for ${name}.`);
      return `  ${name.startsWith("@") ? `"${name}"` : name}: ${version}`;
    }),
  ];
  writeFileSync(
    path.join(repo, "pnpm-workspace.yaml"),
    [
      "catalogMode: strict",
      "catalog:",
      "  # Launchway's own packages, released together.",
      ...entries,
      "",
      "minimumReleaseAge: 4320",
      "minimumReleaseAgeExclude:",
      '  - "@launchway/*"',
      "  - create-launchway",
      "allowBuilds:",
      "  esbuild: false",
      "  nx: false",
      "",
    ].join("\n"),
  );
  writeFileSync(path.join(repo, "nx.json"), "{}\n");
  writeFileSync(path.join(repo, ".npmrc"), `@launchway:registry=${registry.url}\n`);
  writeFileSync(path.join(repo, ".gitignore"), "node_modules\n.nx\n");
  writeFileSync(path.join(repo, "AGENTS.md"), AGENTS);
  log(`creating a repository at Launchway ${FROM} in ${repo}`);
  mustRun("git", ["init", "--quiet", "--initial-branch=main"], repo);
  mustRun("pnpm", ["install", "--reporter=append-only"], repo);
  commit(repo, `Launchway ${FROM}`);
  return repo;
}

function commit(repo: string, message: string): void {
  mustRun("git", ["add", "--all"], repo);
  mustRun(
    "git",
    [
      "-c",
      "user.name=try-update",
      "-c",
      "user.email=try-update@example.com",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--quiet",
      "--message",
      message,
    ],
    repo,
  );
}

function launchway(repo: string, args: readonly string[]): SpawnSyncReturns<string> {
  log(`$ launchway ${args.join(" ")}`);
  const result = run(path.join(repo, "node_modules", ".bin", "launchway"), args, repo);
  const output = `${result.stdout}${result.stderr}`;
  console.log(output.replace(/^/gm, "  │ "));
  return result;
}

const read = (repo: string, file: string) =>
  existsSync(path.join(repo, file)) ? readFileSync(path.join(repo, file), "utf8") : "";
const gitStatus = (repo: string) => mustRun("git", ["status", "--porcelain"], repo).trim();

function catalogVersions(repo: string): Map<string, string> {
  return readCatalog(read(repo, "pnpm-workspace.yaml"));
}

function tryUpdate(packages: Package[], repo: string): void {
  // The dry run changes nothing.
  const dry = launchway(repo, ["update", "--to", TO, "--dry-run"]);
  const dryOutput = `${dry.stdout}${dry.stderr}`;
  expectThat(dry.status === 0, "--dry-run exits 0");
  expectThat(
    /would change:\n.*pnpm-workspace\.yaml/s.test(dryOutput),
    "--dry-run prints the diff's summary",
  );
  expectThat(
    dryOutput.includes("try-update (0.0.1-try.2)"),
    "--dry-run lists the migration it would run",
  );
  expectThat(gitStatus(repo) === "", "--dry-run leaves git status clean");
  expectThat(
    mustRun("git", ["worktree", "list", "--porcelain"], repo).match(/^worktree /gm)?.length === 1,
    "--dry-run removes its worktree",
  );

  // The update.
  const result = launchway(repo, ["update", "--to", TO, "--yes"]);
  const output = `${result.stdout}${result.stderr}`;
  expectThat(result.status === 0, "launchway update exits 0");
  const catalog = catalogVersions(repo);
  expectThat(
    packages.every((pkg) => catalog.get(pkg.name) === TO),
    `the catalog has every @launchway/* package at ${TO} (${[...catalog].map(([n, v]) => `${n}=${v}`).join(", ")})`,
  );
  const lock = read(repo, "pnpm-lock.yaml");
  expectThat(
    !lock.includes(FROM) &&
      packages.every((pkg) => lock.includes(`'${pkg.name}':\n      specifier: ${TO}`)),
    `pnpm-lock.yaml has every package at ${TO} and nothing at ${FROM}`,
  );
  const installed = JSON.parse(read(repo, "node_modules/@launchway/nx/package.json")) as {
    version: string;
  };
  expectThat(installed.version === TO, `node_modules has @launchway/nx ${TO}`);
  expectThat(
    read(repo, ".launchway/try-update.txt") === "Written by the try-update fixture migration.\n",
    "the fixture migration wrote .launchway/try-update.txt",
  );
  expectThat(
    read(repo, "AGENTS.md").includes(`| \`pnpm check\` | Everything |\n${FIXTURE_ROW}\n`),
    "it added the row to AGENTS.md",
  );
  expectThat(!existsSync(path.join(repo, "migrations.json")), "migrations.json is gone");
  expectThat(output.includes(`Launchway ${FROM} → ${TO}.`), "the summary says from and to");
  expectThat(
    output.includes("try-update (0.0.1-try.2): Fixture: writes .launchway/try-update.txt"),
    "the summary lists the migration with its description",
  );
  expectThat(
    /Manual steps the migrations could not do:\n {2}- AGENTS\.md has no heading "Tools"/.test(
      output,
    ),
    "the summary prints the manual step the migration returned",
  );
  expectThat(
    /Changed files \(git status --short\):\n.*AGENTS\.md/s.test(output),
    "the summary shows git status",
  );

  // Again, with the latest version from the registry.
  commit(repo, `Launchway ${TO}`);
  const again = launchway(repo, ["update"]);
  expectThat(again.status === 0, "a second launchway update exits 0");
  expectThat(
    `${again.stdout}${again.stderr}`.includes(`already up to date: Launchway ${TO}`),
    "it says the repository is already up to date (latest from the registry)",
  );
  expectThat(gitStatus(repo) === "", "it changes nothing");
}

async function main(): Promise<number> {
  const keep = process.argv.includes("--keep");
  const work = mkdtempSync(path.join(tmpdir(), "launchway-try-update-"));
  let registry: Registry | undefined;
  let passed = false;
  const stop = () => {
    if (registry) stopVerdaccio(registry);
  };
  process.once("SIGINT", () => {
    stop();
    process.exit(130);
  });
  try {
    const packages = findPackages();
    buildAndPack(packages, work);
    registry = await startVerdaccio(work);
    publish(packages, FROM, false, work, registry);
    publish(packages, TO, true, work, registry);
    const repo = createRepository(packages, work, registry);
    tryUpdate(packages, repo);
    passed = failures.length === 0;
  } catch (error) {
    if (!(error instanceof TryFailure)) throw error;
    console.error(`${NAME}: ${error.message}`);
  } finally {
    if (registry) {
      stop();
      await waitForExit(registry.process);
      log("Verdaccio stopped");
    }
    if (passed && !keep) rmSync(work, { recursive: true, force: true });
    else log(`the temporary folder is kept in ${work}`);
  }
  if (!passed) {
    console.error(`${NAME}: FAILED${failures.length > 0 ? `: ${failures.join("; ")}` : ""}`);
    return 1;
  }
  log("passed: launchway update works end to end.");
  return 0;
}

if (import.meta.main) {
  process.exitCode = await main();
}
