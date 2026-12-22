import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  findUndeclaredPythonImports,
  parsePythonImports,
  pythonModulesOf,
  readPyproject,
  stripStringsAndComments,
} from "./python-imports.ts";

function modules(source: string): string[] {
  return parsePythonImports(source).map((i) => i.module);
}

describe("parsePythonImports", () => {
  it.each([
    ["import os", ["os"]],
    ["import launchway_common", ["launchway_common"]],
    ["import launchway_common.naming as naming", ["launchway_common"]],
    ["import os, sys as system, launchway_common.naming", ["os", "sys", "launchway_common"]],
    ["from launchway_common import naming", ["launchway_common"]],
    ["from launchway_common.naming import to_kebab_case as k", ["launchway_common"]],
    ["from launchway_common import (\n    naming,\n    other,\n)", ["launchway_common"]],
    ["from launchway_common import \\\n    naming", ["launchway_common"]],
    ["import os, \\\n    launchway_common", ["os", "launchway_common"]],
    ["import os; import launchway_common", ["os", "launchway_common"]],
    ["try: import launchway_common\nexcept ImportError: pass", ["launchway_common"]],
    ["if TYPE_CHECKING:\n    from launchway_common import naming", ["launchway_common"]],
  ])("finds the module in %j", (source, expected) => {
    expect(modules(source)).toEqual(expected);
  });

  it.each([
    "from . import naming",
    "from .naming import to_kebab_case",
    "from ..shared import money",
    "from .. import shared",
    "# import launchway_common",
    'x = "import launchway_common"',
    "x = 'from launchway_common import naming'",
    '"""\nimport launchway_common\nfrom launchway_common import naming\n"""',
    "text = '''\nimport launchway_common\n'''",
    "important = 1\nimported_value = 2",
    "raise ValueError() from error",
    "def f():\n    yield from launchway_items()",
    "def import_all(): pass",
  ])("finds nothing in %j", (source) => {
    expect(modules(source)).toEqual([]);
  });

  it("gives the line of each import, also after multi-line strings", () => {
    const source = [
      '"""Docstring',
      "spanning lines.",
      '"""',
      "import os",
      "",
      "from launchway_common import (",
      "    naming,",
      ")",
      "import launchway_billing",
    ].join("\n");
    expect(parsePythonImports(source)).toEqual([
      { module: "os", line: 4 },
      { module: "launchway_common", line: 6 },
      { module: "launchway_billing", line: 9 },
    ]);
  });
});

describe("stripStringsAndComments", () => {
  it("keeps newlines inside strings and handles escaped quotes", () => {
    expect(stripStringsAndComments('a = "x\\"y" # c\nb = """1\n2"""\nc')).toBe(
      'a = "" \nb = ""\n\nc',
    );
  });
});

describe("readPyproject and pythonModulesOf", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function project(files: Record<string, string>): string {
    const dir = mkdtempSync(path.join(tmpdir(), "repo-checks-py-"));
    dirs.push(dir);
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(path.join(dir, path.dirname(file)), { recursive: true });
      writeFileSync(path.join(dir, file), content);
    }
    return dir;
  }

  it("reads the name from [project] only", () => {
    const text =
      '[tool.x]\nname = "not-this"\n\n[project]\nname = "launchway-common" # the name\nversion = "0.0.0"\n';
    expect(readPyproject(text)).toEqual({ name: "launchway-common", moduleNames: [] });
  });

  it("uses module-name from [tool.uv.build-backend] when set", () => {
    const text =
      '[project]\nname = "orders-shared"\n[tool.uv.build-backend]\nmodule-name = "launchway_orders.shared"\n';
    expect(pythonModulesOf(project({}), text)).toEqual(["launchway_orders"]);
  });

  it("uses the packages and modules under src/", () => {
    const dir = project({
      "src/launchway_common/__init__.py": "",
      "src/launchway_extra.py": "",
      "src/not_a_package/data.txt": "",
    });
    expect(pythonModulesOf(dir, '[project]\nname = "launchway-common"\n').sort()).toEqual([
      "launchway_common",
      "launchway_extra",
    ]);
  });

  it("falls back to the normalized project name", () => {
    expect(pythonModulesOf(project({}), '[project]\nname = "Launchway-Orders.Shared"\n')).toEqual([
      "launchway_orders_shared",
    ]);
  });
});

describe("findUndeclaredPythonImports", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function workspace(files: Record<string, string>): string {
    const root = mkdtempSync(path.join(tmpdir(), "repo-checks-pyws-"));
    dirs.push(root);
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
      writeFileSync(path.join(root, file), content);
    }
    return root;
  }

  const files = {
    "libs/py/common/pyproject.toml": '[project]\nname = "launchway-common"\n',
    "libs/py/common/src/launchway_common/__init__.py": "",
    "domains/billing/libs/shared/pyproject.toml": '[project]\nname = "launchway-billing-shared"\n',
    "domains/billing/libs/shared/src/launchway_billing_shared/__init__.py": "",
    "domains/orders/libs/shared/pyproject.toml": '[project]\nname = "launchway-orders-shared"\n',
    "domains/orders/libs/shared/src/launchway_orders_shared/__init__.py":
      "from .money import Money\n",
    "domains/orders/libs/shared/src/launchway_orders_shared/money.py":
      "import os\n\nfrom launchway_common import naming\nfrom launchway_billing_shared import invoices\nimport launchway_billing_shared.more\n",
    "domains/orders/libs/shared/.venv/lib/site.py": "import launchway_billing_shared\n",
    "domains/orders/libs/shared/tests/test_money.py": "from launchway_orders_shared import Money\n",
    "libs/ts/common/package.json": "{}",
  };
  const projects = [
    { name: "launchway-common", root: "libs/py/common", tags: [] },
    { name: "billing-shared", root: "domains/billing/libs/shared", tags: [] },
    { name: "orders-shared", root: "domains/orders/libs/shared", tags: [] },
    { name: "@launchway/common", root: "libs/ts/common", tags: [] },
  ];

  it("returns one edge per undeclared workspace import, with the first place it happens", async () => {
    const root = workspace(files);
    const declared = new Set(["orders-shared\u0000launchway-common"]);
    expect(await findUndeclaredPythonImports(root, projects, declared)).toEqual([
      {
        source: "orders-shared",
        target: "billing-shared",
        undeclaredImport: {
          module: "launchway_billing_shared",
          file: "domains/orders/libs/shared/src/launchway_orders_shared/money.py",
          line: 4,
          distribution: "launchway-billing-shared",
        },
      },
    ]);
  });

  it("reports declared-looking imports too when nothing is declared", async () => {
    const root = workspace(files);
    const edges = await findUndeclaredPythonImports(root, projects, new Set());
    expect(edges.map((e) => `${e.source} -> ${e.target}`).sort()).toEqual([
      "orders-shared -> billing-shared",
      "orders-shared -> launchway-common",
    ]);
  });
});
