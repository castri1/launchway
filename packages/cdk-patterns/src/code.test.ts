import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { findRepoRoot } from "@launchway/config";
import { type App, FileSystem } from "aws-cdk-lib";
import { Annotations, Match, Template } from "aws-cdk-lib/assertions";
import { afterAll, describe, expect, it } from "vitest";
import { bundlePython, nodeCode, PYTHON_RUNTIME, pythonCode } from "./code.ts";
import { ProjectFunction } from "./function.ts";
import { testStack } from "./test-helpers.ts";

// libs/py/common of the repository this package is developed in: a real uv workspace member.
const repoRoot = findRepoRoot(import.meta.dirname);
const temporary: string[] = [];
afterAll(() => {
  for (const dir of temporary) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "launchway-code-test-"));
  temporary.push(dir);
  return dir;
}

/** Every file under a folder, relative to it, and whether any of them is a symbolic link. */
function listFiles(dir: string, prefix = ""): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    const rel = join(prefix, name);
    if (lstatSync(full).isSymbolicLink()) return [`${rel} (symlink)`];
    return lstatSync(full).isDirectory() ? listFiles(full, rel) : [rel];
  });
}

/** Every file under a folder, relative to it, with the SHA-256 of its content. */
function contentHashes(dir: string): Record<string, string> {
  return Object.fromEntries(
    listFiles(dir)
      .sort()
      .map((rel) => [
        rel,
        createHash("sha256")
          .update(readFileSync(join(dir, rel)))
          .digest("hex"),
      ]),
  );
}

/**
 * The interpreter of the Lambda runtime's version, found by uv: a uv-managed Python (CI,
 * CodeBuild) or one on the machine. There may be no `python3.x` command on the PATH. Asked from
 * outside the repository, so uv doesn't answer with the workspace's .venv, which has the
 * workspace packages installed.
 */
function lambdaPython(): string {
  const version = PYTHON_RUNTIME.name.replace(/^python/, "");
  const python = execFileSync("uv", ["python", "find", "--no-project", version], {
    encoding: "utf8",
    cwd: tmpdir(),
  }).trim();
  expect(python).not.toContain(repoRoot);
  return python;
}

/**
 * Runs Python code with only `bundle` on the import path. -I: isolated mode, so the repo's venv,
 * PYTHONPATH and the current folder are not searched.
 */
function runInBundle(bundle: string, code: string): string {
  return execFileSync(
    lambdaPython(),
    ["-I", "-c", `import sys; sys.path.insert(0, sys.argv[1]); ${code}`, bundle],
    { encoding: "utf8", cwd: tmpdir() },
  ).trim();
}

/**
 * A small uv workspace like a Launchway repository: a function package (`demo-fn`) that uses a
 * workspace library (`demo-lib`) and a third-party package, jmespath, whose wheel installs a
 * script (`bin/jp.py`) whose first line is the path of the interpreter uv finds.
 */
function writeDemoWorkspace(root: string): void {
  const files: Record<string, string> = {
    "pyproject.toml": '[tool.uv.workspace]\nmembers = ["fn", "lib"]\n',
    ".python-version": `${PYTHON_RUNTIME.name.replace(/^python/, "")}\n`,
    "lib/pyproject.toml": [
      "[project]",
      'name = "demo-lib"',
      'version = "0.0.0"',
      'requires-python = ">=3.15"',
      "dependencies = []",
      "[build-system]",
      'requires = ["uv_build>=0.14,<0.15"]',
      'build-backend = "uv_build"',
      "",
    ].join("\n"),
    "lib/src/demo_lib/__init__.py": 'def greeting() -> str:\n    return "hello"\n',
    "fn/pyproject.toml": [
      "[project]",
      'name = "demo-fn"',
      'version = "0.0.0"',
      'requires-python = ">=3.15"',
      'dependencies = ["demo-lib", "jmespath==1.1.0"]',
      "[tool.uv.sources]",
      "demo-lib = { workspace = true }",
      "[build-system]",
      'requires = ["uv_build>=0.14,<0.15"]',
      'build-backend = "uv_build"',
      "",
    ].join("\n"),
    "fn/src/demo_fn/__init__.py": "",
    "fn/src/demo_fn/handler.py": [
      "import jmespath",
      "from demo_lib import greeting",
      "",
      "",
      "def handle(event, context):",
      '    return {"greeting": greeting(), "name": jmespath.search("user.name", event)}',
      "",
    ].join("\n"),
  };
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(root, rel, ".."), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
}

/** The only asset folder in the cloud assembly. */
function assetDir(outdir: string): string {
  const assets = readdirSync(outdir).filter((name) => name.startsWith("asset."));
  expect(assets).toHaveLength(1);
  return join(outdir, assets[0] as string);
}

describe("nodeCode", () => {
  it("bundles TypeScript with esbuild into one ES module, without Docker", async () => {
    const stack = testStack(
      (s) =>
        new ProjectFunction(s, "Fn", {
          code: nodeCode(join(import.meta.dirname, "fixtures/handler.ts")),
        }),
      "staging",
      { bundle: true },
    );
    Template.fromStack(stack);
    const dir = assetDir((stack.node.root as App).outdir);
    expect(listFiles(dir).sort()).toEqual(["index.mjs", "index.mjs.map"]);
    expect(readFileSync(join(dir, "index.mjs"), "utf8")).toContain("export {\n  handler\n}");
    const bundle = await import(pathToFileURL(join(dir, "index.mjs")).href);
    expect(await bundle.handler({})).toEqual({ statusCode: 200, body: '{"received":true}' });
  });

  it("gives two entry files of the same package their own bundles", () => {
    const stack = testStack(
      (s) => {
        new ProjectFunction(s, "First", {
          code: nodeCode(join(import.meta.dirname, "fixtures/handler.ts")),
        });
        new ProjectFunction(s, "Second", {
          code: nodeCode(join(import.meta.dirname, "fixtures/other-handler.ts")),
        });
      },
      "staging",
      { bundle: true },
    );
    const functions = Template.fromStack(stack).findResources("AWS::Lambda::Function");
    const keys = Object.values(functions).map(
      (fn) => (fn as { Properties: { Code: { S3Key: unknown } } }).Properties.Code.S3Key,
    );
    expect(keys).toHaveLength(2);
    expect(new Set(keys.map((k) => JSON.stringify(k))).size).toBe(2);
  });

  it("adds no CDK warnings to the stack, for TypeScript or Python code", () => {
    const stack = testStack((s) => {
      new ProjectFunction(s, "Node", {
        code: nodeCode(join(import.meta.dirname, "fixtures/handler.ts")),
      });
      new ProjectFunction(s, "Python", {
        code: pythonCode(
          join(repoRoot, "libs/py/common"),
          "launchway-common",
          "launchway_common.handler",
        ),
      });
    });
    const warnings = Annotations.fromStack(stack)
      .findWarning("*", Match.anyValue())
      .map((w) => `${w.id}: ${String(w.entry.data)}`);
    expect(warnings).toEqual([]);
  });

  it("fails clearly when the entry file is missing", () => {
    expect(() => nodeCode("does/not/exist.ts")).toThrow(/does not exist/);
  });
});

describe("pythonCode", () => {
  it("installs a workspace package as real files that import in the Lambda's Python version", () => {
    const out = tempDir();
    bundlePython(join(repoRoot, "libs/py/common"), "launchway-common", out);

    const files = listFiles(out);
    expect(files).toContain(join("launchway_common", "__init__.py"));
    expect(
      files.filter(
        (f) => f.endsWith(".pth") || f.includes("symlink") || f.includes("__editable__"),
      ),
    ).toEqual([]);
    expect(files.some((f) => f.endsWith("direct_url.json"))).toBe(false);

    const output = runInBundle(out, "import launchway_common; print(launchway_common.__file__)");
    expect(output).toBe(join(out, "launchway_common", "__init__.py"));
    console.log(`Python bundle in ${out}:\n${files.sort().join("\n")}\nimported from ${output}`);
  });

  it("gives the same bundle, and asset hash, from two checkout folders", () => {
    // Two copies of one workspace at different absolute paths, each with its own .venv (whose
    // interpreter uv uses), like two CodeBuild runs in /codebuild/output/src<random>/src.
    const first = join(tempDir(), "checkout");
    const second = join(tempDir(), "another", "deeper", "copy-of-the-checkout");
    writeDemoWorkspace(first);
    execFileSync("uv", ["lock", "--quiet"], { cwd: first, stdio: "pipe" });
    writeDemoWorkspace(second);
    cpSync(join(first, "uv.lock"), join(second, "uv.lock"));
    const bundles = [first, second].map((root) => {
      execFileSync("uv", ["venv", "--quiet"], { cwd: root, stdio: "pipe" });
      // Inside the checkout, like cdk.out.
      const out = join(root, "fn", "cdk.out", "asset");
      mkdirSync(out, { recursive: true });
      bundlePython(join(root, "fn"), "demo-fn", out);
      return out;
    });
    const [a, b] = bundles as [string, string];

    const files = Object.keys(contentHashes(a));
    expect(files).toContain(join("jmespath", "__init__.py"));
    expect(files).toContain(join("demo_lib", "__init__.py"));
    // Console scripts carry the interpreter's path; install metadata carries the source's path
    // (direct_url.json) and timestamps (uv_cache.json).
    expect(
      files.filter((f) =>
        /^bin\/|\/(INSTALLER|REQUESTED|direct_url\.json|uv_cache\.json)$|\.pyc$/.test(f),
      ),
    ).toEqual([]);
    expect(readFileSync(join(a, "jmespath-1.1.0.dist-info", "RECORD"), "utf8")).not.toContain(
      "bin/",
    );
    // Same files with the same content, so the same asset hash (CDK's fingerprint of the folder).
    expect(contentHashes(b)).toEqual(contentHashes(a));
    expect(FileSystem.fingerprint(b)).toBe(FileSystem.fingerprint(a));
  });

  it("bundles a function whose handler and dependencies import and run in the Lambda's Python version", () => {
    const root = join(tempDir(), "checkout");
    writeDemoWorkspace(root);
    execFileSync("uv", ["lock", "--quiet"], { cwd: root, stdio: "pipe" });
    const out = tempDir();
    bundlePython(join(root, "fn"), "demo-fn", out);

    const output = runInBundle(
      out,
      [
        "import json, jmespath, demo_lib, demo_fn.handler as h",
        "print(json.dumps({'result': h.handle({'user': {'name': 'Ada'}}, None), 'files': [m.__file__ for m in (jmespath, demo_lib, h)]}))",
      ].join("; "),
    );
    const { result, files } = JSON.parse(output) as { result: unknown; files: string[] };
    expect(result).toEqual({ greeting: "hello", name: "Ada" });
    for (const file of files) expect(file.startsWith(join(out, "/"))).toBe(true);
  });

  it("bundles during synthesis, without Docker", () => {
    const stack = testStack(
      (s) =>
        new ProjectFunction(s, "Fn", {
          code: pythonCode(
            join(repoRoot, "libs/py/common"),
            "launchway-common",
            "launchway_common.handler",
          ),
        }),
      "staging",
      { bundle: true },
    );
    Template.fromStack(stack);
    const dir = assetDir((stack.node.root as App).outdir);
    expect(existsSync(join(dir, "launchway_common", "__init__.py"))).toBe(true);
  });

  it("fails clearly for a package that is not in the workspace", () => {
    expect(() =>
      bundlePython(join(repoRoot, "libs/py/common"), "no-such-package", tempDir()),
    ).toThrow(/uv export failed:\n.*does not have a member no-such-package/);
  });
});
