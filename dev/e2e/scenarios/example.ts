/**
 * (e) `create-launchway --example` adds the orders example, and the repository passes `pnpm check`.
 * With the packages installed from the registry: the knowledge catalog says where every
 * suppression is declared, and Launchway's Python libraries (libs/py) import, pass their tests
 * and are bundled into a Python project that depends on them.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { assert, type Context, type Scenario } from "../lib.ts";
import { createFlags, npxCreate, prepareForCheck, readJson } from "./common.ts";

interface CatalogSuppression {
  readonly rule: string;
  readonly resource: string;
  readonly declaredAt: string | null;
  readonly calledFrom: string | null;
}

interface Catalog {
  readonly projects: readonly { name: string; suppressions: CatalogSuppression[] }[];
}

/** Every suppression in the repository's knowledge catalog, with its project. */
function catalogSuppressions(repo: string): (CatalogSuppression & { project: string })[] {
  const catalog = readJson<Catalog>(path.join(repo, "docs", "catalog", "catalog.json"));
  return catalog.projects.flatMap((p) => p.suppressions.map((s) => ({ ...s, project: p.name })));
}

const show = (s: CatalogSuppression & { project: string }) =>
  `${s.project} ${s.resource} ${s.rule}: declaredAt ${s.declaredAt}, calledFrom ${s.calledFrom}`;

/** Replaces `anchor` in a file of the repository; fails if the file doesn't hold it once. */
function edit(repo: string, file: string, anchor: string, replacement: string): void {
  const full = path.join(repo, file);
  const text = readFileSync(full, "utf8");
  assert(
    text.split(anchor).length === 2,
    `${file} does not hold this once, so the scenario can't edit it:\n${anchor}`,
  );
  writeFileSync(full, text.replace(anchor, replacement));
}

/** Whether a synthesized asset of the infra folder holds the Python package `module`. */
function bundles(repo: string, infra: string, module: string): boolean {
  const out = path.join(repo, infra, "cdk.out");
  if (!existsSync(out)) return false;
  return readdirSync(out, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("asset."))
    .some((entry) => existsSync(path.join(out, entry.name, module, "__init__.py")));
}

const ORDERS_API_STACK = "domains/orders/projects/orders-api/infra/src/stack.ts";
const INVOICE_WORKER = "domains/orders/projects/invoice-worker";

function checkSuppressions(repo: string): void {
  const found = catalogSuppressions(repo);
  assert(found.length > 0, "the example's knowledge catalog lists no suppression.");
  const lost = found.filter((s) => s.declaredAt === null);
  assert(
    lost.length === 0,
    `suppressions without declaredAt in docs/catalog/catalog.json:\n${lost.map(show).join("\n")}`,
  );
  const machine = found.filter((s) =>
    [s.declaredAt, s.calledFrom].some(
      (p) => p !== null && (path.isAbsolute(p) || p.includes(".pnpm")),
    ),
  );
  assert(
    machine.length === 0,
    `suppression locations that depend on the machine:\n${machine.map(show).join("\n")}`,
  );
}

async function checkPythonLibraries(ctx: Context, repo: string): Promise<void> {
  const imported = await ctx.run(
    "uv",
    [
      "run",
      "--frozen",
      "python",
      "-c",
      "import launchway_common, launchway_flags; print('imported', launchway_flags.is_enabled.__name__, launchway_common.__name__)",
    ],
    { cwd: repo },
  );
  assert(
    imported.includes("imported is_enabled launchway_common"),
    `launchway_flags and launchway_common did not import:\n${imported}`,
  );
  const tested = await ctx.run("uv", ["run", "--frozen", "pytest", "libs/py"], { cwd: repo });
  assert(/\b\d+ passed\b/.test(tested), `pytest libs/py:\n${tested}`);
}

export const example: Scenario = {
  name: "example",
  description:
    "`create-launchway --example` makes a repository with orders that passes `pnpm check`; its catalog says where suppressions are declared, and its Python libraries work",
  needs: ["create-launchway", "preset"],
  async run(ctx) {
    ctx.step("npx create-launchway e2e-example --yes --example …");
    await ctx.run("npx", npxCreate(ctx, "e2e-example", ["--yes", ...createFlags(), "--example"]));
    const repo = path.join(ctx.dir, "e2e-example");
    assert(
      existsSync(path.join(repo, "domains", "orders")),
      "--example did not add domains/orders.",
    );
    await prepareForCheck(ctx, repo);

    ctx.step("the catalog says where each of the patterns' suppressions is declared");
    checkSuppressions(repo);

    ctx.step("Launchway's Python libraries (libs/py) import and pass their tests");
    await checkPythonLibraries(ctx, repo);

    ctx.step("a suppress() call in a stack file; launchway-flags in a Python project");
    edit(
      repo,
      ORDERS_API_STACK,
      '  type ProjectStack,\n} from "@launchway/cdk-patterns";',
      '  type ProjectStack,\n  suppress,\n} from "@launchway/cdk-patterns";',
    );
    edit(
      repo,
      ORDERS_API_STACK,
      '  api.addRoute("GET", "/health", getHealth);\n',
      '  api.addRoute("GET", "/health", getHealth);\n  suppress(getHealth, "AwsSolutions-L1", "e2e: a suppression declared in the repository\'s own stack file.");\n',
    );
    assert(
      !bundles(repo, `${INVOICE_WORKER}/infra`, "launchway_flags"),
      "invoice-worker's bundle holds launchway_flags before it depends on it.",
    );
    edit(
      repo,
      `${INVOICE_WORKER}/app/pyproject.toml`,
      "dependencies = [\n",
      'dependencies = [\n  "launchway-flags",\n',
    );
    edit(
      repo,
      `${INVOICE_WORKER}/app/pyproject.toml`,
      "[tool.uv.sources]\n",
      "[tool.uv.sources]\nlaunchway-flags = { workspace = true }\n",
    );
    await ctx.run("uv", ["lock"], { cwd: repo });
    await ctx.run("uv", ["sync", "--locked"], { cwd: repo });
    await ctx.run("pnpm", ["format"], { cwd: repo });
    ctx.step("pnpm knowledge");
    await ctx.run("pnpm", ["knowledge"], { cwd: repo });

    checkSuppressions(repo);
    const own = catalogSuppressions(repo).find(
      (s) => s.project === "orders-api" && s.rule === "AwsSolutions-L1",
    );
    assert(
      own?.declaredAt === ORDERS_API_STACK && own.calledFrom === null,
      `the suppression in ${ORDERS_API_STACK} is not declared there in the catalog: ${own ? show(own) : "missing"}`,
    );
    assert(
      bundles(repo, `${INVOICE_WORKER}/infra`, "launchway_flags"),
      "invoice-worker depends on launchway-flags, but its synthesized bundle has no launchway_flags.",
    );
    ctx.step(
      `catalog: ${catalogSuppressions(repo)
        .map((s) => `${s.project} ${s.rule} → ${s.declaredAt}`)
        .join("; ")}`,
    );

    ctx.step("pnpm check in the new repository");
    await ctx.run("pnpm", ["check"], { cwd: repo });
    // The `terminal` scenario runs its commands again, as a person would.
    ctx.shared.set("example.repo", repo);
  },
};
