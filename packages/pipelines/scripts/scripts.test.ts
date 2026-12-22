import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { BUILD_OUTPUT, binOrBeforeBins, buildSpec, deploySpec } from "../src/buildspecs.ts";
import { copySteps, STEP_SCRIPTS, stepScriptsDir } from "./copy-steps.ts";
import { stacksForEnvironment } from "./stacks-for.ts";
import { unitProjects } from "./unit-projects.ts";

function manifest(stacks: Record<string, string | undefined>): string {
  const artifacts: Record<string, unknown> = { Tree: { type: "cdk:tree" } };
  for (const [id, environment] of Object.entries(stacks)) {
    artifacts[id] = { type: "aws:cloudformation:stack", environment };
    artifacts[`${id}.assets`] = { type: "cdk:asset-manifest", environment };
  }
  return JSON.stringify({ version: "55.0.0", artifacts });
}

describe("stacks-for", () => {
  const assembly = manifest({
    "orders-orders-api-staging": "aws://222222222222/us-east-1",
    "orders-orders-api-prod": "aws://333333333333/us-east-1",
  });

  it("selects the stacks of one account and region", () => {
    expect(stacksForEnvironment(assembly, "222222222222", "us-east-1")).toEqual([
      "orders-orders-api-staging",
    ]);
    expect(stacksForEnvironment(assembly, "333333333333", "us-east-1")).toEqual([
      "orders-orders-api-prod",
    ]);
  });

  it("fails when no stack matches, so nothing is deployed on a guess", () => {
    expect(() => stacksForEnvironment(assembly, "333333333333", "eu-west-1")).toThrow(
      /no stack for aws:\/\/333333333333\/eu-west-1/,
    );
  });

  it("fails on a stack without a concrete environment", () => {
    const agnostic = manifest({
      "a-staging": "aws://222222222222/us-east-1",
      b: "aws://unknown-account/unknown-region",
    });
    expect(() => stacksForEnvironment(agnostic, "222222222222", "us-east-1")).toThrow(
      /without a concrete account and region: b/,
    );
  });
});

describe("unit-projects", () => {
  const graph = JSON.stringify({
    graph: {
      nodes: { "orders-api-infra": {}, "orders-api": {}, contracts: {}, patterns: {}, other: {} },
      dependencies: {
        "orders-api-infra": [{ target: "orders-api" }, { target: "patterns" }],
        "orders-api": [{ target: "contracts" }, { target: "npm:ajv" }],
        contracts: [],
        patterns: [{ target: "npm:aws-cdk-lib" }],
        other: [{ target: "patterns" }],
      },
    },
  });

  it("lists the unit and every project it depends on, not npm packages or dependents", () => {
    expect(unitProjects(graph, "orders-api-infra")).toEqual([
      "contracts",
      "orders-api",
      "orders-api-infra",
      "patterns",
    ]);
  });

  it("fails on an unknown unit", () => {
    expect(() => unitProjects(graph, "nope")).toThrow(/no Nx project named "nope"/);
  });
});

describe("buildspecs", () => {
  const unit = { name: "orders-api-infra", root: "domains/orders/projects/orders-api/infra" };
  const compute = (step: "build" | "deploy") =>
    ({
      step,
      compute: "arm-small",
      packageJson: `${unit.root}/package.json`,
      chosenByUnit: false,
    }) as const;
  const build = buildSpec(unit, compute("build")) as {
    env: { variables: Record<string, string> };
    phases: Record<string, { commands: string[] }>;
    artifacts: Record<string, unknown>;
  };
  const commands = Object.values(build.phases).flatMap((p) => p.commands);

  it("installs the pinned toolchain and the locked dependencies", () => {
    expect(build.env.variables).toEqual(
      expect.objectContaining({ UNIT: unit.name, UNIT_ROOT: unit.root }),
    );
    expect(commands).toContain("bash platform/pipelines/scripts/install-toolchain.sh all");
    expect(commands).toContain("uv python install");
    expect(commands).toContain("pnpm install --frozen-lockfile --ignore-scripts");
    expect(commands).toContain("uv sync --locked");
  });

  it("checks the unit and its dependencies, synthesizes every environment and checks the templates", () => {
    const order = [
      'pnpm exec nx run-many -t lint typecheck test -p "$PROJECTS" --outputStyle=static',
      'pnpm synth "$UNIT"',
      '(cd "$UNIT_ROOT" && if [ -x "$CODEBUILD_SRC_DIR/node_modules/.bin/launchway-check" ]; then pnpm exec launchway-check templates; else node "$CODEBUILD_SRC_DIR/tools/repo-checks/src/templates/main.ts"; fi)',
    ].map((c) => commands.indexOf(c));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("runs the Launchway bins, or the paths from before packages/ when the commit has no bins", () => {
    expect(commands).toContain(
      'PROJECTS="$(if [ -x "node_modules/.bin/launchway-pipeline" ]; then pnpm exec launchway-pipeline unit-projects "/tmp/nx-graph.json" "$UNIT"; else node platform/pipelines/scripts/unit-projects.ts "/tmp/nx-graph.json" "$UNIT"; fi)"',
    );
    expect(commands).toContain(
      'if [ -x "node_modules/.bin/launchway-pipeline" ]; then pnpm exec launchway-pipeline copy-steps .pipeline-output; else cp platform/pipelines/scripts/stacks-for.ts platform/pipelines/scripts/change-sets.ts .pipeline-output/; fi',
    );
    expect(commands).toContain(
      "cp .node-version platform/pipelines/scripts/install-toolchain.sh .pipeline-output/",
    );
    // No Build command runs a file of packages/ by path: a repository created with Launchway has none.
    expect(commands.join("\n")).not.toContain("packages/");
  });

  it("outputs the assembly and the repository's own CDK CLI, never a floating version", () => {
    expect(build.artifacts).toEqual({ "base-directory": ".pipeline-output", files: ["**/*"] });
    expect(commands).toContain(
      'cp -R "$(readlink -f node_modules/aws-cdk)/." .pipeline-output/aws-cdk/',
    );
    expect(JSON.stringify(build)).not.toMatch(/npx|@latest/);
  });

  it("deploys with the packaged CLI, only the target's stacks, without prompts", () => {
    const deploy = deploySpec(
      { name: "staging", account: "222222222222", region: "us-east-1" },
      compute("deploy"),
    ) as {
      phases: Record<string, { commands: string[] }>;
    };
    const lines = Object.values(deploy.phases).flatMap((p) => p.commands);
    expect(lines).toContain(`bash ${BUILD_OUTPUT.toolchain} node`);
    expect(lines).toContain(
      'STACKS="$(node stacks-for.ts cdk.out "$TARGET_ACCOUNT" "$TARGET_REGION")"',
    );
    expect(lines.at(-1)).toBe(
      "node aws-cdk/bin/cdk deploy --app cdk.out --exclusively --require-approval never --ci --no-notices --progress events $STACKS",
    );
    expect(JSON.stringify(deploy)).not.toMatch(/npx|@latest/);
  });
});

describe("binOrBeforeBins", () => {
  const temps: string[] = [];
  afterAll(() => {
    for (const dir of temps) rmSync(dir, { recursive: true, force: true });
  });

  /** Runs a command in a folder where `pnpm` and `node` only print how they were called. */
  function runIn(withBin: boolean, command: string): string {
    const dir = mkdtempSync(path.join(tmpdir(), "bin-or-before-"));
    temps.push(dir);
    const fakes = path.join(dir, "fakes");
    mkdirSync(fakes);
    for (const tool of ["pnpm", "node"]) {
      writeFileSync(path.join(fakes, tool), `#!/bin/sh\necho "${tool} $*"\n`);
      chmodSync(path.join(fakes, tool), 0o755);
    }
    if (withBin) {
      mkdirSync(path.join(dir, "node_modules", ".bin"), { recursive: true });
      writeFileSync(path.join(dir, "node_modules", ".bin", "launchway-pipeline"), "#!/bin/sh\n");
      chmodSync(path.join(dir, "node_modules", ".bin", "launchway-pipeline"), 0o755);
    }
    const result = spawnSync("bash", ["-e", "-c", command], {
      cwd: dir,
      encoding: "utf8",
      env: { PATH: `${fakes}:/usr/bin:/bin` },
    });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trim();
  }

  const command = binOrBeforeBins(
    "launchway-pipeline",
    'unit-projects "g.json" "u"',
    'node platform/pipelines/scripts/unit-projects.ts "g.json" "u"',
  );

  it("runs the bin when the commit installs it", () => {
    expect(runIn(true, command)).toBe("pnpm exec launchway-pipeline unit-projects g.json u");
  });

  it("runs the command from before the bins when the commit has none (decision 0005, Rollout)", () => {
    expect(runIn(false, command)).toBe("node platform/pipelines/scripts/unit-projects.ts g.json u");
  });
});

describe("copy-steps", () => {
  const temps: string[] = [];
  afterAll(() => {
    for (const dir of temps) rmSync(dir, { recursive: true, force: true });
  });

  it("copies exactly the scripts the deploy buildspecs run, under their names", () => {
    expect(STEP_SCRIPTS).toEqual([BUILD_OUTPUT.stacksFor, BUILD_OUTPUT.changeSets]);
    const out = path.join(mkdtempSync(path.join(tmpdir(), "copy-steps-")), "output");
    temps.push(path.dirname(out));
    const scripts = stepScriptsDir(import.meta.url);
    expect(copySteps(scripts, out)).toEqual(STEP_SCRIPTS.map((file) => path.join(out, file)));
    for (const file of STEP_SCRIPTS) {
      expect(readFileSync(path.join(out, file), "utf8")).toBe(
        readFileSync(path.join(scripts, file), "utf8"),
      );
    }
  });

  it("finds the TypeScript sources from the source and from the compiled file in dist/", () => {
    const root = path.resolve(import.meta.dirname, "..");
    expect(stepScriptsDir(pathToFileURL(path.join(root, "scripts", "copy-steps.ts")).href)).toBe(
      path.join(root, "scripts"),
    );
    expect(
      stepScriptsDir(pathToFileURL(path.join(root, "dist", "scripts", "copy-steps.js")).href),
    ).toBe(path.join(root, "scripts"));
  });

  it("fails with a fix when the sources are missing", () => {
    const empty = mkdtempSync(path.join(tmpdir(), "copy-steps-empty-"));
    temps.push(empty);
    expect(() => copySteps(empty, path.join(empty, "out"))).toThrow(
      /has no stacks-for\.ts, change-sets\.ts\. The @launchway\/pipelines package must ship its scripts\/\*\.ts sources/,
    );
  });
});
