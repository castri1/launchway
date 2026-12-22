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
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { manualStep } from "../migrations/helpers.ts";
import { readCatalog } from "../shared/catalog.ts";
import {
  chooseRelease,
  compareVersions,
  findManualSteps,
  type Migration,
  parseArgs,
  parseReleaseTimes,
  type RunOptions,
  type RunResult,
  type UpdateDeps,
  UpdateError,
  update,
} from "./update.ts";

const PACKAGES = ["@launchway/cdk-patterns", "@launchway/config", "@launchway/nx"];

function workspaceYaml(version: string, extra = ""): string {
  return `packages:
  - domains/*/projects/*/*

catalog:
  # Launchway's own packages, released together.
${PACKAGES.map((name) => `  "${name}": ${version}`).join("\n")}
  nx: 24.1.1

minimumReleaseAge: 4320
minimumReleaseAgeExclude:
  - "@launchway/*"
  - create-launchway
${extra}`;
}

const MIGRATION: Migration = {
  package: "@launchway/nx",
  name: "add-update-command",
  version: "1.1.0",
  description: "Lists launchway update in AGENTS.md",
};

/** The fake clock's time. */
const NOW = new Date("2026-12-21T12:00:00Z");
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 86_400_000).toISOString();

interface Call {
  readonly command: string;
  readonly cwd: string;
}

/**
 * A repository in a temporary folder and a fake runner that plays git, pnpm, Nx and uv on it:
 * `nx migrate` raises the catalog (`group` lists what @launchway/nx's packageGroup raises) and
 * writes migrations.json; `--run-migrations` prints `nxOutput` and may change pyproject.toml.
 */
class Fake {
  readonly root: string;
  readonly temp: string;
  readonly calls: Call[] = [];
  readonly out: string[] = [];
  readonly err: string[] = [];
  dirty = "";
  latest = "1.1.0";
  /** What `pnpm view @launchway/nx time --json` prints; undefined: it fails. */
  times: Record<string, string> | undefined = {
    created: daysAgo(30),
    modified: daysAgo(10),
    "1.0.0": daysAgo(30),
    "1.1.0": daysAgo(10),
  };
  migrations: Migration[] = [MIGRATION];
  group = PACKAGES;
  nxOutput = "";
  changePyproject = false;
  fail: string | undefined;
  answer: boolean | undefined;

  constructor() {
    this.temp = mkdtempSync(path.join(tmpdir(), "launchway-update-test-"));
    this.root = path.join(this.temp, "repo");
    mkdirSync(this.root);
    writeFileSync(path.join(this.root, "pnpm-workspace.yaml"), workspaceYaml("1.0.0"));
    writeFileSync(path.join(this.root, "nx.json"), "{}\n");
    writeFileSync(
      path.join(this.root, "package.json"),
      JSON.stringify({ name: "acme", scripts: { format: "biome check --write ." } }),
    );
    writeFileSync(path.join(this.root, "pyproject.toml"), "[tool.uv.workspace]\nmembers = []\n");
  }

  /** The calls, with the folder they ran in when it is not the repository. */
  commands(): string[] {
    return this.calls.map((call) =>
      call.cwd === this.root ? call.command : `${call.command}  (in ${path.basename(call.cwd)})`,
    );
  }

  deps(): UpdateDeps {
    return {
      run: (command, args, options) => this.run(command, args, options),
      confirm:
        this.answer === undefined
          ? undefined
          : async (question) => {
              this.out.push(question);
              return this.answer as boolean;
            },
      log: (text) => this.out.push(text),
      error: (text) => this.err.push(text),
      tempDir: () => mkdtempSync(path.join(this.temp, "dry-run-")),
      now: () => NOW,
    };
  }

  async run(command: string, args: readonly string[], options: RunOptions): Promise<RunResult> {
    const line = [command, ...args].join(" ");
    this.calls.push({ command: line, cwd: options.cwd });
    const ok = (stdout = ""): RunResult => ({ status: 0, stdout, stderr: "" });
    if (this.fail !== undefined && line.startsWith(this.fail)) {
      return { status: 1, stdout: "", stderr: `${line} broke` };
    }
    const at = (file: string) => path.join(options.cwd, file);
    if (line === "git status --porcelain") {
      return ok(options.cwd === this.root ? this.dirty : "");
    }
    if (line === `pnpm view @launchway/nx version`) return ok(`${this.latest}\n`);
    if (line === "pnpm view @launchway/nx time --json") {
      if (this.times === undefined) return { status: 1, stdout: "", stderr: "ERR_PNPM_FETCH_404" };
      return ok(`${JSON.stringify(this.times, null, 2)}\n`);
    }
    const migrate = /^pnpm exec nx migrate @launchway\/nx@(.+)$/.exec(line);
    if (migrate) {
      expect(options.env).toMatchObject({ NX_DAEMON: "false" });
      const to = migrate[1] as string;
      let yaml = readFileSync(at("pnpm-workspace.yaml"), "utf8");
      for (const name of this.group) yaml = yaml.replace(`"${name}": 1.0.0`, `"${name}": ${to}`);
      writeFileSync(at("pnpm-workspace.yaml"), yaml);
      if (this.migrations.length > 0) {
        writeFileSync(at("migrations.json"), JSON.stringify({ migrations: this.migrations }));
      }
      return ok();
    }
    if (line === "pnpm exec nx migrate --run-migrations --agentic=false") {
      expect(existsSync(at("migrations.json"))).toBe(true);
      if (this.changePyproject) {
        writeFileSync(at("pyproject.toml"), '[tool.uv.workspace]\nmembers = ["x"]\n');
      }
      return ok(this.nxOutput);
    }
    const worktree = /^git worktree add --detach (.+) HEAD$/.exec(line);
    if (worktree) {
      cpSync(this.root, worktree[1] as string, { recursive: true });
      return ok();
    }
    const removed = /^git worktree remove --force (.+)$/.exec(line);
    if (removed) {
      rmSync(removed[1] as string, { recursive: true, force: true });
      return ok();
    }
    if (line === "git diff --cached --stat") {
      return ok(" pnpm-workspace.yaml | 6 +++---\n 1 file changed\n");
    }
    return ok();
  }

  cleanup(): void {
    rmSync(this.temp, { recursive: true, force: true });
  }
}

let fake: Fake;
beforeEach(() => {
  fake = new Fake();
});
afterEach(() => fake.cleanup());

const catalogOf = (root: string) =>
  readCatalog(readFileSync(path.join(root, "pnpm-workspace.yaml"), "utf8"));

describe("launchway update", () => {
  it("refuses a dirty working tree and says how to fix it", async () => {
    fake.dirty = " M platform/config/environments.ts\n?? notes.txt";
    expect(await update(fake.root, { dryRun: false, yes: true }, fake.deps())).toBe(1);
    expect(fake.commands()).toEqual(["git status --porcelain"]);
    expect(fake.err.join("\n")).toMatch(/uncommitted changes:\n {3}M platform\/config/);
    expect(fake.err.join("\n")).toMatch(
      /commit these changes \(or set them aside with `git stash push -u`\)/,
    );
  });

  it("says when the repository is already up to date, and changes nothing", async () => {
    fake.latest = "1.0.0";
    expect(await update(fake.root, { dryRun: false, yes: true }, fake.deps())).toBe(0);
    expect(fake.commands()).toEqual(["git status --porcelain", "pnpm view @launchway/nx version"]);
    expect(fake.out.join("\n")).toContain("already up to date: Launchway 1.0.0");
    expect(await update(fake.root, { to: "1.0.0", dryRun: false, yes: true }, fake.deps())).toBe(0);
  });

  it("raises the versions, installs, migrates, formats and summarises", async () => {
    fake.dirty = "";
    fake.nxOutput = [
      "Ran add-update-command from @launchway/nx",
      "",
      " NX   Some migrations have additional information, see below.",
      "",
      `- ${manualStep("Add `pnpm launchway update` to the table in docs/README.md.")}`,
    ].join("\n");
    const deps = fake.deps();
    const run = deps.run;
    let statusCalls = 0;
    const result = await update(
      fake.root,
      { dryRun: false, yes: true },
      {
        ...deps,
        run: async (command, args, options) => {
          if (command === "git" && args[0] === "status" && statusCalls++ > 0) {
            fake.calls.push({ command: "git status --porcelain", cwd: options.cwd });
            return { status: 0, stdout: " M pnpm-workspace.yaml\n M pnpm-lock.yaml\n", stderr: "" };
          }
          return run(command, args, options);
        },
      },
    );
    expect(result).toBe(0);
    expect(fake.commands()).toEqual([
      "git status --porcelain",
      "pnpm view @launchway/nx version",
      "pnpm view @launchway/nx time --json",
      "pnpm exec nx migrate @launchway/nx@1.1.0",
      "pnpm install --no-frozen-lockfile",
      "pnpm exec nx migrate --run-migrations --agentic=false",
      "pnpm format",
      "git status --porcelain",
    ]);
    expect(Object.fromEntries(catalogOf(fake.root))).toMatchObject(
      Object.fromEntries(PACKAGES.map((name) => [name, "1.1.0"])),
    );
    expect(existsSync(path.join(fake.root, "migrations.json"))).toBe(false);
    const output = fake.out.join("\n");
    expect(output).toContain(
      "launchway update: Launchway 1.0.0 → 1.1.0.\nLaunchway 1.1.0 was published 2026-12-11 12:00 UTC (10 days ago).\n",
    );
    expect(output).toContain("  - add-update-command (1.1.0): Lists launchway update in AGENTS.md");
    expect(output).toContain("   M pnpm-workspace.yaml\n   M pnpm-lock.yaml");
    expect(output).toContain(
      "Manual steps the migrations could not do:\n  - Add `pnpm launchway update` to the table in docs/README.md.",
    );
    expect(output).toMatch(
      /Next: run `pnpm check`, review the changes, and open a pull request\.$/,
    );
  });

  it("runs uv lock only when a migration changed pyproject.toml", async () => {
    fake.changePyproject = true;
    expect(await update(fake.root, { dryRun: false, yes: true }, fake.deps())).toBe(0);
    expect(fake.commands().slice(5, 8)).toEqual([
      "pnpm exec nx migrate --run-migrations --agentic=false",
      "uv lock",
      "pnpm format",
    ]);
    expect(fake.commands()).toHaveLength(9);
  });

  it("skips the migrations when the version has none, and the formatting without a script", async () => {
    fake.migrations = [];
    writeFileSync(path.join(fake.root, "package.json"), "{}");
    expect(await update(fake.root, { dryRun: false, yes: true }, fake.deps())).toBe(0);
    expect(fake.commands()).toEqual([
      "git status --porcelain",
      "pnpm view @launchway/nx version",
      "pnpm view @launchway/nx time --json",
      "pnpm exec nx migrate @launchway/nx@1.1.0",
      "pnpm install --no-frozen-lockfile",
      "git status --porcelain",
    ]);
    const output = fake.out.join("\n");
    expect(output).toContain("(none: this version changes no files of the repository)");
    expect(output).toContain("package.json has no format script");
  });

  it("keeps every @launchway/* package at one version, even one nx migrate missed", async () => {
    fake.group = ["@launchway/nx", "@launchway/config"];
    expect(await update(fake.root, { to: "1.1.0", dryRun: false, yes: true }, fake.deps())).toBe(0);
    expect(catalogOf(fake.root).get("@launchway/cdk-patterns")).toBe("1.1.0");
    expect(catalogOf(fake.root).get("nx")).toBe("24.1.1");
    expect(fake.out.join("\n")).toContain("nx migrate did not raise @launchway/cdk-patterns");
  });

  it("asks before changing files, and needs --yes without a terminal", async () => {
    expect(await update(fake.root, { dryRun: false, yes: false }, fake.deps())).toBe(1);
    expect(fake.err.join("\n")).toContain("run it again with --yes");
    fake.answer = false;
    expect(await update(fake.root, { dryRun: false, yes: false }, fake.deps())).toBe(1);
    expect(fake.out.join("\n")).toContain("Update Launchway from 1.0.0 to 1.1.0");
    expect(fake.commands().filter((command) => command.includes("nx migrate"))).toEqual([]);
    fake.answer = true;
    expect(await update(fake.root, { dryRun: false, yes: false }, fake.deps())).toBe(0);
    expect(catalogOf(fake.root).get("@launchway/nx")).toBe("1.1.0");
  });

  it("stops at a failing step and says how to recover", async () => {
    fake.fail = "pnpm install --no-frozen-lockfile";
    expect(await update(fake.root, { dryRun: false, yes: true }, fake.deps())).toBe(1);
    expect(fake.commands().at(-1)).toBe("pnpm install --no-frozen-lockfile");
    expect(fake.err.join("\n")).toMatch(
      /`pnpm install --no-frozen-lockfile` failed .*\n.*pnpm install --no-frozen-lockfile broke\nFix: .*git checkout -- \./s,
    );
    // node_modules already has the new versions, and git does not restore it.
    expect(fake.err.join("\n")).toContain(
      `nothing is committed: \`git checkout -- . && git clean -fd && pnpm install\` in ${fake.root} restores it`,
    );
  });

  it("refuses to go back, to run in Launchway's own repository, and to fight minimumReleaseAge", async () => {
    expect(await update(fake.root, { to: "0.9.0", dryRun: false, yes: true }, fake.deps())).toBe(1);
    expect(fake.err.at(-1)).toContain("Updates only go forward");

    writeFileSync(path.join(fake.root, "pnpm-workspace.yaml"), workspaceYaml("workspace:*"));
    expect(await update(fake.root, { dryRun: false, yes: true }, fake.deps())).toBe(1);
    expect(fake.err.at(-1)).toContain("this repository develops Launchway itself");

    writeFileSync(
      path.join(fake.root, "pnpm-workspace.yaml"),
      workspaceYaml("1.0.0").replace('  - "@launchway/*"\n', ""),
    );
    expect(await update(fake.root, { dryRun: false, yes: true }, fake.deps())).toBe(1);
    expect(fake.err.at(-1)).toContain('minimumReleaseAgeExclude:\n  - "@launchway/*"');
    expect(fake.commands().filter((command) => command.includes("nx migrate"))).toEqual([]);
  });
});

describe("launchway update --dry-run", () => {
  it("updates a temporary worktree, prints the diff and removes it", async () => {
    fake.nxOutput = `  - ${manualStep("Check the alarms.")}`;
    expect(await update(fake.root, { dryRun: true, yes: false }, fake.deps())).toBe(0);
    const commands = fake.commands();
    expect(commands[3]).toMatch(/^git worktree add --detach .*\/repository HEAD$/);
    expect(commands.slice(4, 10)).toEqual([
      "pnpm install --frozen-lockfile  (in repository)",
      "pnpm exec nx migrate @launchway/nx@1.1.0  (in repository)",
      "pnpm install --no-frozen-lockfile  (in repository)",
      "pnpm exec nx migrate --run-migrations --agentic=false  (in repository)",
      "pnpm format  (in repository)",
      "git add --all  (in repository)",
    ]);
    expect(commands.slice(10)).toEqual([
      "git diff --cached --stat  (in repository)",
      expect.stringMatching(/^git worktree remove --force .*\/repository$/),
      "git worktree prune",
    ]);
    expect(catalogOf(fake.root).get("@launchway/nx")).toBe("1.0.0");
    const output = fake.out.join("\n");
    expect(output).toContain("would change:\n   pnpm-workspace.yaml | 6 +++---");
    expect(output).toContain("Migrations that would run:\n  - add-update-command (1.1.0)");
    expect(output).toContain("Manual steps it would leave:\n  - Check the alarms.");
    expect(output).toContain(`Nothing was changed in ${fake.root}.`);
    expect(dryRunFolders()).toEqual([]);
  });

  it("removes the worktree when a step fails", async () => {
    fake.fail = "pnpm exec nx migrate @launchway/nx";
    expect(await update(fake.root, { dryRun: true, yes: false }, fake.deps())).toBe(1);
    expect(fake.commands().slice(-2)).toEqual([
      expect.stringMatching(/^git worktree remove --force .*\/repository$/),
      "git worktree prune",
    ]);
    expect(dryRunFolders()).toEqual([]);
    expect(catalogOf(fake.root).get("@launchway/nx")).toBe("1.0.0");
    // The worktree is gone by now: nothing for the person to restore.
    const error = fake.err.join("\n");
    expect(error).toContain("failed (exit code 1) in the dry run's temporary worktree.");
    expect(error).toContain(
      "this was a dry run, so the repository is untouched: it ran in a temporary worktree of HEAD, which has been removed.",
    );
    expect(error).not.toContain("git checkout");
  });

  it("works on a dirty tree, saying that uncommitted changes are left out", async () => {
    fake.dirty = " M README.md";
    expect(await update(fake.root, { dryRun: true, yes: false }, fake.deps())).toBe(0);
    expect(fake.out[0]).toContain("Uncommitted changes are not included.");
  });

  it("prints the target's publish date", async () => {
    expect(await update(fake.root, { dryRun: true, yes: false }, fake.deps())).toBe(0);
    expect(fake.out.join("\n")).toContain(
      "would change:\n   pnpm-workspace.yaml | 6 +++---\n   1 file changed\nLaunchway 1.1.0 was published 2026-12-11 12:00 UTC (10 days ago).",
    );
  });
});

describe("launchway update and releases younger than 3 days", () => {
  const WAITING =
    "launchway update: the newest release, 1.2.0, was published 2026-12-20 12:00 UTC; Launchway waits 3 days before taking a release unless you name it: launchway update --to 1.2.0";

  it("takes the newest release that is 3 days old when the latest is younger", async () => {
    fake.latest = "1.2.0";
    fake.times = {
      "1.0.0": daysAgo(30),
      "1.1.0": daysAgo(10),
      "1.1.1-rc.1": daysAgo(5),
      "1.2.0": daysAgo(1),
      "2.0.0-beta.1": daysAgo(20),
    };
    expect(await update(fake.root, { dryRun: false, yes: true }, fake.deps())).toBe(0);
    expect(fake.commands()).toContain("pnpm exec nx migrate @launchway/nx@1.1.0");
    expect(catalogOf(fake.root).get("@launchway/nx")).toBe("1.1.0");
    const output = fake.out.join("\n");
    expect(output).toContain(`${WAITING}\nUpdating to 1.1.0 instead.`);
    expect(output).toContain("Launchway 1.1.0 was published 2026-12-11 12:00 UTC (10 days ago).");
  });

  it("waits, changing nothing, when no newer release is 3 days old", async () => {
    fake.latest = "1.2.0";
    fake.times = { "1.0.0": daysAgo(30), "1.1.0": daysAgo(2), "1.2.0": daysAgo(1) };
    expect(await update(fake.root, { dryRun: false, yes: true }, fake.deps())).toBe(0);
    expect(fake.commands()).toEqual([
      "git status --porcelain",
      "pnpm view @launchway/nx version",
      "pnpm view @launchway/nx time --json",
    ]);
    expect(fake.out).toEqual([`${WAITING}\nThis repository stays at Launchway 1.0.0.`]);
    expect(fake.err).toEqual([]);
    expect(catalogOf(fake.root).get("@launchway/nx")).toBe("1.0.0");
  });

  it("takes the latest once it is 3 days old", async () => {
    fake.times = { "1.0.0": daysAgo(30), "1.1.0": daysAgo(3) };
    expect(await update(fake.root, { dryRun: false, yes: true }, fake.deps())).toBe(0);
    expect(fake.commands()).toContain("pnpm exec nx migrate @launchway/nx@1.1.0");
    expect(fake.out.join("\n")).not.toContain("waits 3 days");
    expect(fake.out.join("\n")).toContain(
      "Launchway 1.1.0 was published 2026-12-18 12:00 UTC (3 days ago).",
    );
  });

  it("stops when the registry does not say when the latest was published", async () => {
    fake.times = undefined;
    expect(await update(fake.root, { dryRun: false, yes: true }, fake.deps())).toBe(1);
    expect(fake.err.at(-1)).toContain("Could not read when @launchway/nx 1.1.0 was published");
    expect(fake.err.at(-1)).toMatch(/launchway update --to 1\.1\.0$/);
    expect(fake.commands().filter((command) => command.includes("nx migrate"))).toEqual([]);
  });

  it("takes a young release that --to names, printing its publish date", async () => {
    fake.times = { "1.0.0": daysAgo(30), "1.1.0": daysAgo(2 / 24) };
    expect(await update(fake.root, { to: "1.1.0", dryRun: false, yes: true }, fake.deps())).toBe(0);
    expect(fake.commands()).toContain("pnpm exec nx migrate @launchway/nx@1.1.0");
    expect(fake.out[0]).toBe(
      "launchway update: Launchway 1.1.0 was published 2026-12-21 10:00 UTC (less than a day ago); it is younger than 3 days, and taken because --to names it.",
    );
  });

  it("goes on with --to when the registry does not say when it was published", async () => {
    fake.times = undefined;
    expect(await update(fake.root, { to: "1.1.0", dryRun: false, yes: true }, fake.deps())).toBe(0);
    expect(fake.out.join("\n")).toContain(
      "The registry did not say when Launchway 1.1.0 was published.",
    );
  });
});

describe("launchway update with @launchway/* packages at different versions", () => {
  const mixed = (nx: string, cdkPatterns: string) =>
    workspaceYaml(nx).replace(
      `"@launchway/cdk-patterns": ${nx}`,
      `"@launchway/cdk-patterns": ${cdkPatterns}`,
    );

  it("aligns them to the version @launchway/nx is already at, then is up to date", async () => {
    writeFileSync(path.join(fake.root, "pnpm-workspace.yaml"), mixed("1.1.0", "1.0.0"));
    expect(await update(fake.root, { dryRun: false, yes: true }, fake.deps())).toBe(0);
    expect(fake.commands()).toEqual([
      "git status --porcelain",
      "pnpm view @launchway/nx version",
      "pnpm view @launchway/nx time --json",
      "pnpm install --no-frozen-lockfile",
      "git status --porcelain",
    ]);
    expect(Object.fromEntries(catalogOf(fake.root))).toMatchObject(
      Object.fromEntries(PACKAGES.map((name) => [name, "1.1.0"])),
    );
    const output = fake.out.join("\n");
    expect(output).not.toContain("already up to date");
    expect(output).toContain(
      "launchway update: every @launchway/* package aligned to Launchway 1.1.0.",
    );
    expect(output).toContain(
      "Notes:\n  - Aligned @launchway/cdk-patterns (was 1.0.0) to 1.1.0: Launchway's packages are released together, and the catalog had them at different versions.",
    );

    fake.out.length = 0;
    expect(await update(fake.root, { to: "1.1.0", dryRun: false, yes: true }, fake.deps())).toBe(0);
    expect(fake.out).toEqual([
      "launchway update: this repository is already up to date: Launchway 1.1.0.",
    ]);
  });

  it("asks before aligning, naming what it sets", async () => {
    writeFileSync(path.join(fake.root, "pnpm-workspace.yaml"), mixed("1.1.0", "1.0.0"));
    fake.answer = false;
    expect(await update(fake.root, { to: "1.1.0", dryRun: false, yes: false }, fake.deps())).toBe(
      1,
    );
    expect(fake.out.join("\n")).toContain("Align every @launchway/* package to 1.1.0 in");
    expect(fake.out.join("\n")).toContain("The catalog has @launchway/cdk-patterns (was 1.0.0)");
  });

  it("refuses a target below one of them", async () => {
    writeFileSync(path.join(fake.root, "pnpm-workspace.yaml"), mixed("1.0.0", "1.2.0"));
    expect(await update(fake.root, { to: "1.1.0", dryRun: false, yes: true }, fake.deps())).toBe(1);
    expect(fake.err.at(-1)).toContain(
      "The catalog has @launchway/cdk-patterns at 1.2.0, newer than 1.1.0. Launchway's packages move together and only forward: run launchway update --to 1.2.0.",
    );
    expect(fake.commands().filter((command) => command.includes("nx migrate"))).toEqual([]);
  });
});

function dryRunFolders(): string[] {
  return readdirSync(fake.temp).filter((name) => name.startsWith("dry-run-"));
}

describe("its parts", () => {
  it("parses its options", () => {
    expect(parseArgs([])).toEqual({ to: undefined, dryRun: false, yes: false });
    expect(parseArgs(["--to", "1.2.0", "--dry-run", "--yes"])).toEqual({
      to: "1.2.0",
      dryRun: true,
      yes: true,
    });
    expect(parseArgs(["--to=1.2.0"])).toMatchObject({ to: "1.2.0" });
    expect(parseArgs(["--help"])).toBe("help");
    expect(() => parseArgs(["--to"])).toThrow(UpdateError);
    expect(() => parseArgs(["--force"])).toThrow(/Unknown option "--force"/);
  });

  it("compares versions as semver does, prereleases included", () => {
    const sorted = [
      "0.0.1-try.1",
      "0.0.1-try.2",
      "0.0.1-try.10",
      "0.0.1",
      "0.1.0-alpha",
      "0.1.0-alpha.1",
      "0.1.0-beta",
      "0.1.0",
      "1.0.0",
      "1.10.0",
    ];
    expect([...sorted].reverse().sort(compareVersions)).toEqual(sorted);
    expect(compareVersions("1.0.0", "1.0.0+build")).toBe(0);
  });

  it("reads publish times from pnpm view, in both of its shapes", () => {
    const times = { created: "2026-01-01T00:00:00.000Z", "1.0.0": "2026-01-02T03:04:05.000Z" };
    expect(parseReleaseTimes(JSON.stringify(times))).toEqual(
      new Map([["1.0.0", new Date("2026-01-02T03:04:05.000Z")]]),
    );
    expect(parseReleaseTimes(JSON.stringify({ time: times, version: "1.0.0" }))?.size).toBe(1);
    expect(parseReleaseTimes("")).toBeUndefined();
    expect(parseReleaseTimes("{ not json")).toBeUndefined();
  });

  it("chooses a release 3 days old, a prerelease only from a prerelease", () => {
    const times = new Map(
      Object.entries({
        "1.0.0": daysAgo(30),
        "1.1.0-rc.1": daysAgo(10),
        "1.1.0": daysAgo(1),
      }).map(([version, date]) => [version, new Date(date)]),
    );
    expect(chooseRelease("1.0.0", "1.1.0", times, NOW)).toBeUndefined();
    expect(chooseRelease("1.0.0-rc.1", "1.1.0", times, NOW)).toBe("1.1.0-rc.1");
    expect(chooseRelease("1.0.0", "1.1.0", times, new Date(NOW.getTime() + 2 * 86_400_000))).toBe(
      "1.1.0",
    );
  });

  it("finds the manual steps in Nx's output, in both of its shapes, once each", () => {
    const step = manualStep("Run pnpm account:deploy staging.");
    const output = `\u001b[1m NX \u001b[22m Next steps\n- ${step}\n  - ${step}\nRelay these notes:\n  - Unrelated note`;
    expect(findManualSteps(output)).toEqual(["Run pnpm account:deploy staging."]);
  });
});
