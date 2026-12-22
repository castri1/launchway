import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DeployUnit, RunOptions } from "@launchway/platform-shared";
import { type Events, fakeRunner, type Reply } from "@launchway/platform-shared/testing";
import { afterAll, describe, expect, it } from "vitest";
import { computeAffected, describeAffected } from "./affected.ts";
import { parseGraph, parseJsonArray, withDependents } from "./nx.ts";
import { pyprojectName } from "./python.ts";

const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const ROOT = "/repo";

/** A repository root with pyproject.toml files at the given folders (pythonProjects reads them). */
function pythonRoot(pyprojects: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), "release-test-"));
  temps.push(root);
  for (const [dir, name] of Object.entries(pyprojects)) {
    mkdirSync(path.join(root, dir), { recursive: true });
    writeFileSync(path.join(root, dir, "pyproject.toml"), `[project]\nname = "${name}"\n`);
  }
  return root;
}
const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);

const unit = (name: string, kind: DeployUnit["kind"] = "project"): DeployUnit => ({
  name,
  root: `somewhere/${name}`,
  kind,
});
const UNITS = [
  unit("invoice-worker-infra"),
  unit("orders-api-infra"),
  unit("orders-infra", "domain-infra"),
  unit("platform-pipelines", "pipelines"),
];

const GRAPH = {
  graph: {
    nodes: {
      "invoice-worker-infra": { name: "invoice-worker-infra", data: { root: "iw/infra" } },
      "invoice-worker": { name: "invoice-worker", data: { root: "iw/app" } },
      "orders-contracts": { name: "orders-contracts", data: { root: "contracts/python" } },
      "orders-api-infra": { name: "orders-api-infra", data: { root: "api/infra" } },
    },
    dependencies: {
      "invoice-worker-infra": [{ source: "invoice-worker-infra", target: "invoice-worker" }],
      "invoice-worker": [
        { source: "invoice-worker", target: "orders-contracts" },
        { source: "invoice-worker", target: "npm:boto3" },
      ],
    },
  },
};

interface Scenario {
  /** Commits this clone has; others are unknown. */
  commits?: string[];
  ancestor?: boolean;
  checkedOut?: string;
  files?: string[];
  nxAll?: string[];
  nxByFiles?: string[];
  /** `uv export` output by `<package>@base` or `<package>@head`. */
  exports?: Record<string, string>;
  baseUnits?: DeployUnit[];
  /** The units at head (default UNITS). */
  headUnits?: DeployUnit[];
}

function setup(scenario: Scenario = {}, root = ROOT) {
  const events: Events = [];
  const commits = scenario.commits ?? [BASE, HEAD];
  const reply = (line: string, options: RunOptions): Reply => {
    const commit = /^git rev-parse --verify --quiet (\S+)\^\{commit\}$/.exec(line)?.[1];
    if (commit !== undefined) {
      const sha = commit === "HEAD" ? (scenario.checkedOut ?? HEAD) : commit;
      return commits.includes(sha) ? { stdout: `${sha}\n` } : { status: 1 };
    }
    if (line.startsWith("git merge-base --is-ancestor")) {
      return { status: scenario.ancestor === false ? 1 : 0 };
    }
    if (line.startsWith("git diff --name-only")) {
      return { stdout: `${(scenario.files ?? []).join("\n")}\n` };
    }
    if (line.includes("nx show projects --affected --files=")) {
      return { stdout: `${JSON.stringify(scenario.nxByFiles ?? [])}\n` };
    }
    if (line.includes("nx show projects --affected")) {
      // Nx sometimes prints a notice before the JSON.
      return { stdout: `NX  a notice\n${JSON.stringify(scenario.nxAll ?? [])}\n` };
    }
    const graphFile = /nx graph --file=(\S+)$/.exec(line)?.[1];
    if (graphFile !== undefined) {
      writeFileSync(graphFile, JSON.stringify(GRAPH));
      return {};
    }
    const pkg = /^uv export --package (\S+)/.exec(line)?.[1];
    if (pkg !== undefined) {
      const side = options.cwd === root ? "head" : "base";
      const output = scenario.exports?.[`${pkg}@${side}`];
      return output === undefined ? { status: 2, stderr: "no such package" } : { stdout: output };
    }
    return undefined;
  };
  const runner = fakeRunner(events, reply);
  const findUnits = (dir: string) =>
    dir === root ? (scenario.headUnits ?? UNITS) : (scenario.baseUnits ?? UNITS);
  const logs: string[] = [];
  return {
    events,
    logs,
    run: (base: string | undefined) =>
      computeAffected(
        { runner, repoRoot: root, log: (l) => logs.push(l), findUnits },
        { ...(base !== undefined ? { base } : {}), head: HEAD },
      ),
  };
}

describe("computeAffected", () => {
  it.each([
    [undefined, "no-base"],
    ["", "no-base"],
    ["0000000000000000000000000000000000000000", "no-base"],
  ])(
    "with base %j every unit is affected and the pipelines app goes first",
    async (base, reason) => {
      const result = await setup().run(base);
      expect(result).toMatchObject({
        reason,
        units: ["invoice-worker-infra", "orders-api-infra", "orders-infra", "platform-pipelines"],
        pipelinesFirst: true,
        pipelinesUnit: "platform-pipelines",
      });
    },
  );

  it("a base this clone doesn't have affects every unit", async () => {
    const result = await setup({ commits: [HEAD] }).run(BASE);
    expect(result.reason).toBe("base-unknown");
    expect(result.units).toHaveLength(4);
  });

  it("a base that is not an ancestor (force push) affects every unit", async () => {
    const result = await setup({ ancestor: false }).run(BASE);
    expect(result.reason).toBe("not-ancestor");
    expect(result.units).toHaveLength(4);
  });

  it("keeps only the deploy units among Nx's affected projects", async () => {
    const { run, events } = setup({
      files: ["api/app/src/a.ts"],
      nxAll: ["orders-api", "orders-api-infra", "@launchway/common"],
    });
    const result = await run(BASE);
    expect(result).toMatchObject({
      reason: "diff",
      base: BASE,
      head: HEAD,
      units: ["orders-api-infra"],
      pipelinesFirst: false,
      addedUnits: [],
      removedUnits: [],
    });
    expect(events).toContain(
      `${ROOT}/node_modules/.bin/nx show projects --affected --base=${BASE} --head=${HEAD} --json`,
    );
    // The commit is read with git archive, never by checking it out.
    expect(events.some((e) => e.startsWith(`git archive --format=tar -o `))).toBe(true);
    expect(events.some((e) => /^git (checkout|switch|worktree|stash|reset)/.test(e))).toBe(false);
  });

  it("nothing affected starts nothing", async () => {
    const result = await setup({ files: ["README.md"], nxAll: [] }).run(BASE);
    expect(result.units).toEqual([]);
    expect(result.pipelinesFirst).toBe(false);
  });

  it("the pipelines app goes first when it is affected", async () => {
    const result = await setup({ nxAll: ["platform-pipelines", "orders-infra"] }).run(BASE);
    expect(result.units).toEqual(["orders-infra", "platform-pipelines"]);
    expect(result.pipelinesFirst).toBe(true);
  });

  it("a new unit makes the pipelines app go first, even if nothing else changed for it", async () => {
    const result = await setup({
      nxAll: ["orders-infra"],
      baseUnits: UNITS.filter((u) => u.name !== "orders-infra"),
    }).run(BASE);
    expect(result.addedUnits).toEqual(["orders-infra"]);
    expect(result.units).toEqual(["orders-infra", "platform-pipelines"]);
    expect(result.pipelinesFirst).toBe(true);
  });

  it("a unit whose compute changed makes the pipelines app go first", async () => {
    const result = await setup({
      nxAll: ["invoice-worker-infra"],
      baseUnits: UNITS,
      headUnits: UNITS.map((u) =>
        u.name === "invoice-worker-infra" ? { ...u, compute: { deploy: "microvm-512mb" } } : u,
      ),
    }).run(BASE);
    expect(result.units).toEqual(["invoice-worker-infra", "platform-pipelines"]);
    expect(result.pipelinesFirst).toBe(true);
  });

  it("a removed unit makes the pipelines app go first", async () => {
    const result = await setup({
      nxAll: [],
      baseUnits: [...UNITS, unit("old-infra")],
    }).run(BASE);
    expect(result.removedUnits).toEqual(["old-infra"]);
    expect(result.units).toEqual(["platform-pipelines"]);
    expect(result.pipelinesFirst).toBe(true);
  });

  it("uv.lock: the units of Python projects whose exported dependencies changed, and their dependents", async () => {
    const root = pythonRoot({
      "iw/app": "orders-invoice-worker",
      "contracts/python": "orders-contracts",
    });
    const scenario = setup(
      {
        files: ["uv.lock"],
        // Nx calls everything that lists uv.lock as a task input affected.
        nxAll: ["invoice-worker", "invoice-worker-infra", "orders-api-infra", "orders-contracts"],
        exports: {
          "orders-invoice-worker@base": "boto3==1.0\npydantic==2.0\n",
          "orders-invoice-worker@head": "# comment\npydantic==2.0\nboto3==1.1\n",
          "orders-contracts@base": "pydantic==2.0\n",
          "orders-contracts@head": "pydantic==2.0\n",
        },
      },
      root,
    );
    const result = await scenario.run(BASE);
    expect(result.pythonChanged).toEqual(["invoice-worker"]);
    expect(result.units).toEqual(["invoice-worker-infra"]);
    // With only uv.lock changed, Nx is asked about no other file.
    expect(scenario.events.some((e) => e.includes("--files="))).toBe(false);
  });

  it("uv.lock: a changed shared Python library affects the units that depend on it", async () => {
    const root = pythonRoot({
      "iw/app": "orders-invoice-worker",
      "contracts/python": "orders-contracts",
    });
    const scenario = setup(
      {
        files: ["uv.lock"],
        exports: {
          "orders-invoice-worker@base": "x\n",
          "orders-invoice-worker@head": "x\n",
          "orders-contracts@base": "pydantic==2.0\n",
          "orders-contracts@head": "pydantic==2.1\n",
        },
      },
      root,
    );
    const result = await scenario.run(BASE);
    expect(result.pythonChanged).toEqual(["orders-contracts"]);
    expect(result.units).toEqual(["invoice-worker-infra"]);
  });

  it("uv.lock with other files: Nx's answer for the other files, kept only if Nx also gives it for the whole change", async () => {
    const root = pythonRoot({ "iw/app": "orders-invoice-worker" });
    const scenario = setup(
      {
        files: ["uv.lock", "api/app/src/a.ts", "package.json"],
        nxAll: ["invoice-worker-infra", "orders-api-infra"],
        // A file list with package.json in it makes Nx answer too widely.
        nxByFiles: ["orders-api-infra", "orders-infra"],
        exports: {
          "orders-invoice-worker@base": "boto3==1.0\n",
          "orders-invoice-worker@head": "boto3==1.0\n",
        },
      },
      root,
    );
    const result = await scenario.run(BASE);
    expect(result.pythonChanged).toEqual([]);
    expect(result.units).toEqual(["orders-api-infra"]);
    expect(scenario.events).toContain(
      `${root}/node_modules/.bin/nx show projects --affected --files=api/app/src/a.ts,package.json --json`,
    );
  });

  it("a Python package that can't be exported at the new commit fails with uv's error", async () => {
    const root = pythonRoot({ "iw/app": "orders-invoice-worker" });
    const scenario = setup({ files: ["uv.lock"], exports: {} }, root);
    await expect(scenario.run(BASE)).rejects.toThrow(/failed at the new commit: no such package/);
  });

  it("warns when the checked-out commit is not head", async () => {
    const other = "c".repeat(40);
    const scenario = setup({ commits: [BASE, HEAD, other], checkedOut: other, nxAll: [] });
    await scenario.run(BASE);
    expect(scenario.logs.join("\n")).toMatch(/Nx reads the project graph from the working tree/);
    // The head commit is unpacked for uv and the unit list.
    expect(scenario.events.filter((e) => e.startsWith("git archive"))).toHaveLength(2);
  });
});

describe("describeAffected", () => {
  it("lists the pipelines, and says when the pipelines app goes first", () => {
    expect(
      describeAffected({
        base: BASE,
        head: HEAD,
        reason: "diff",
        units: ["orders-infra", "platform-pipelines"],
        pipelinesFirst: true,
        pipelinesUnit: "platform-pipelines",
        addedUnits: ["orders-infra"],
        removedUnits: [],
        pythonChanged: [],
      }),
    ).toEqual([
      "aaaaaaa..bbbbbbb: 2 pipeline(s) to start:",
      "  orders-infra",
      "  platform-pipelines",
      "New units: orders-infra.",
      "platform-pipelines goes first: the other pipelines start once it has succeeded.",
    ]);
  });

  it("says when nothing starts, and why everything would", () => {
    const none = {
      base: BASE,
      head: HEAD,
      reason: "diff" as const,
      units: [],
      pipelinesFirst: false,
      pipelinesUnit: null,
      addedUnits: [],
      removedUnits: [],
      pythonChanged: [],
    };
    expect(describeAffected(none)).toEqual([
      "aaaaaaa..bbbbbbb: no deploy unit is affected; no pipeline starts.",
    ]);
    expect(describeAffected({ ...none, base: null, reason: "no-base", units: ["x"] })[0]).toBe(
      "bbbbbbb: no earlier commit to compare with, so every unit is affected.",
    );
  });
});

describe("Nx output", () => {
  it("parseJsonArray takes the last JSON list and ignores notices", () => {
    expect(parseJsonArray('NX  Daemon is not running\n["a","b"]\n')).toEqual(["a", "b"]);
    expect(() => parseJsonArray("nothing")).toThrow(/no JSON list/);
    expect(() => parseJsonArray("[1]")).toThrow(/other than a list of project names/);
  });

  it("parseGraph keeps workspace projects only, and withDependents follows dependents", () => {
    const graph = parseGraph(JSON.stringify(GRAPH));
    expect(graph.dependencies).toEqual([
      { source: "invoice-worker-infra", target: "invoice-worker" },
      { source: "invoice-worker", target: "orders-contracts" },
    ]);
    expect([...withDependents(graph, ["orders-contracts"])].sort()).toEqual([
      "invoice-worker",
      "invoice-worker-infra",
      "orders-contracts",
    ]);
    expect([...withDependents(graph, ["orders-api-infra"])]).toEqual(["orders-api-infra"]);
  });
});

describe("pyprojectName", () => {
  it("reads [project] name only", () => {
    expect(
      pyprojectName(
        '[tool.x]\nname = "no"\n\n[project]\nversion = "1"\nname = "orders-invoice-worker"\n',
      ),
    ).toBe("orders-invoice-worker");
    expect(pyprojectName('[tool.uv]\nname = "x"\n')).toBeUndefined();
  });
});
