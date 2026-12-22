import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { AssetHashType, DockerImage } from "aws-cdk-lib";
import { Code, Runtime } from "aws-cdk-lib/aws-lambda";
import { buildSync } from "esbuild";

/** The Node.js runtime of every TypeScript Lambda. */
export const NODE_RUNTIME = Runtime.NODEJS_26_X;
/** The Python runtime of every Python Lambda. It matches the workspace's `.python-version`. */
export const PYTHON_RUNTIME = Runtime.PYTHON_3_15;
const PYTHON_VERSION = "3.15";
/**
 * uv's name for the Lambda ARM64 platform. Python 3.15 runs on Amazon Linux 2023, whose glibc is
 * 2.34; uv also accepts wheels for older manylinux versions (2014 is glibc 2.17).
 */
const PYTHON_PLATFORM = "aarch64-manylinux_2_34";

/** A Lambda's code, runtime and handler, ready for the patterns' functions. */
export interface FunctionCode {
  readonly code: Code;
  readonly runtime: Runtime;
  readonly handler: string;
}

/** The bundling image is never used: bundling always runs locally, without Docker. */
const NO_DOCKER = DockerImage.fromRegistry("launchway/local-bundling-only");

export interface NodeCodeOptions {
  /** The handler's export name in the entry file. Default: `handler`. */
  readonly exportName?: string;
  /** Packages left out of the bundle, such as ones a Lambda layer provides. Default: none. */
  readonly external?: string[];
}

/**
 * Bundles a TypeScript Lambda with esbuild, on this machine and without Docker, into one ES
 * module (`index.mjs`) with a source map.
 *
 * @param entry the handler file, absolute or relative to the current directory, such as
 *   `join(import.meta.dirname, "../app/src/handler.ts")`.
 */
export function nodeCode(entry: string, options: NodeCodeOptions = {}): FunctionCode {
  const entryPath = resolve(entry);
  if (!existsSync(entryPath)) {
    throw new Error(`nodeCode(): the entry file ${entryPath} does not exist.`);
  }
  const packageDir = findUp(dirname(entryPath), "package.json") ?? dirname(entryPath);
  // No `exclude`: the asset is hashed from the bundle (OUTPUT) and the source folder is never
  // copied, so CDK ignores it and warns that it does nothing (@aws-cdk/core:meaninglessExclude).
  const code = Code.fromAsset(packageDir, {
    assetHashType: AssetHashType.OUTPUT,
    bundling: {
      image: NO_DOCKER,
      // CDK caches bundling by source folder and bundling options, and `local` is not part of
      // that key. Without the entry here, two functions from the same package would share one
      // bundle. The command is never run (bundling is always local) and adds no warning.
      command: [
        "launchway-node-bundle",
        relative(packageDir, entryPath),
        ...(options.external ?? []),
      ],
      local: {
        tryBundle(outputDir: string): boolean {
          const result = buildSync({
            entryPoints: [entryPath],
            outfile: join(outputDir, "index.mjs"),
            bundle: true,
            platform: "node",
            format: "esm",
            target: "node26",
            sourcemap: true,
            sourcesContent: false,
            legalComments: "none",
            external: options.external ?? [],
            // Some CommonJS dependencies call require(); ES modules have no require of their own.
            banner: {
              js: "import { createRequire as __launchwayCreateRequire } from 'node:module'; const require = __launchwayCreateRequire(import.meta.url);",
            },
            logLevel: "warning",
          });
          if (result.errors.length > 0) {
            throw new Error(`nodeCode(): esbuild failed for ${entryPath}.`);
          }
          return true;
        },
      },
    },
  });
  return { code, runtime: NODE_RUNTIME, handler: `index.${options.exportName ?? "handler"}` };
}

/**
 * Packages a Python project of the uv workspace for Lambda on ARM64, on this machine and
 * without Docker. The package, its workspace libraries and its locked dependencies are
 * installed as real files: no editable installs, no `.pth` links, which fail in Lambda.
 *
 * Steps, run from the workspace root (the folder with `uv.lock`):
 * 1. `uv export --package <packageName> --no-dev --no-editable --frozen`, split into
 *    third-party requirements (with hashes) and workspace members.
 * 2. `uv pip install --target <out> --python-platform aarch64-manylinux_2_34
 *    --python-version 3.15 --no-deps --only-binary :all:` for the third-party ones, so no
 *    package is compiled for this machine by mistake.
 * 3. The same with `UV_NO_EDITABLE=1` for the workspace members, which uv builds as wheels.
 *
 * The bundle is reproducible: its asset hash depends only on the code and `uv.lock`, not on
 * where the repository is checked out (CodeBuild uses a new folder for every run), the time or
 * the machine. Otherwise every pipeline run would update the function. Hence `--no-compile`
 * (no `.pyc`) and `--no-installer-metadata` (no `INSTALLER`, `REQUESTED`, `direct_url.json`
 * with the source's absolute path, or `uv_cache.json` with timestamps). Then `bin/` is removed,
 * because its scripts start with the path of this checkout's interpreter and a Lambda never
 * runs them; each `RECORD` lists only the files left; and the packages' metadata is checked
 * for the checkout's path.
 *
 * @param projectDir the folder with the project's `pyproject.toml`.
 * @param packageName the project name in its `pyproject.toml`, such as `invoice-worker`.
 * @param handler the handler as `module.function`, such as `invoice_worker.handler.handle`.
 */
export function pythonCode(projectDir: string, packageName: string, handler: string): FunctionCode {
  const dir = resolve(projectDir);
  if (!existsSync(join(dir, "pyproject.toml"))) {
    throw new Error(`pythonCode(): ${dir} has no pyproject.toml.`);
  }
  if (!/^[A-Za-z_][\w.]*\.[A-Za-z_]\w*$/.test(handler)) {
    throw new Error(`pythonCode(): handler "${handler}" must look like module.function.`);
  }
  // No `exclude`; see nodeCode().
  const code = Code.fromAsset(dir, {
    assetHashType: AssetHashType.OUTPUT,
    bundling: {
      image: NO_DOCKER,
      // Part of CDK's bundling cache key; see nodeCode(). Never run.
      command: ["launchway-python-bundle", packageName],
      local: {
        tryBundle(outputDir: string): boolean {
          bundlePython(dir, packageName, outputDir);
          return true;
        },
      },
    },
  });
  return { code, runtime: PYTHON_RUNTIME, handler };
}

/**
 * Installs a uv workspace package and its dependencies into `outputDir` for Lambda ARM64.
 * Exported for tests and for checking a package by hand.
 */
export function bundlePython(projectDir: string, packageName: string, outputDir: string): void {
  const root = findUp(resolve(projectDir), "uv.lock");
  if (root === undefined) {
    throw new Error(
      `pythonCode(): no uv.lock found above ${projectDir}. Is it in the uv workspace?`,
    );
  }
  const work = mkdtempSync(join(tmpdir(), "launchway-python-"));
  try {
    const exportArgs = [
      "export",
      "--package",
      packageName,
      "--no-dev",
      "--no-editable",
      "--frozen",
      "--no-header",
      "--no-annotate",
    ];
    // Third-party packages, pinned with hashes.
    const thirdParty = join(work, "third-party.txt");
    uv(root, [...exportArgs, "--no-emit-workspace", "--no-emit-local", "-o", thirdParty]);
    // Everything, one requirement per line; workspace members are the local paths.
    const all = uv(root, [...exportArgs, "--no-hashes"]);
    const local = all
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith(".") || line.startsWith("/"))
      .map((line) => resolve(root, line));
    if (local.length === 0) {
      throw new Error(`pythonCode(): uv export found no workspace package named "${packageName}".`);
    }
    const localFile = join(work, "workspace.txt");
    writeFileSync(localFile, `${local.join("\n")}\n`);

    const installArgs = [
      "pip",
      "install",
      "--target",
      outputDir,
      "--python-platform",
      PYTHON_PLATFORM,
      "--python-version",
      PYTHON_VERSION,
      "--no-deps",
      "--no-compile",
      "--no-installer-metadata",
      "--quiet",
    ];
    if (hasRequirements(thirdParty)) {
      uv(root, [...installArgs, "--only-binary", ":all:", "-r", thirdParty]);
    }
    uv(root, [...installArgs, "-r", localFile], { UV_NO_EDITABLE: "1" });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  cleanPythonBundle(outputDir);
  checkNoLocalPaths(outputDir, [root, outputDir]);
}

/**
 * Removes what depends on the machine or the checkout folder, so the asset hash is stable,
 * and fails if anything is still installed as a link to the source.
 */
function cleanPythonBundle(outputDir: string): void {
  // uv's lock file for the target folder.
  rmSync(join(outputDir, ".lock"), { force: true });
  // Console scripts (such as jmespath's bin/jp.py): their first line is the absolute path of the
  // interpreter uv found, in this checkout's .venv. The Lambda runtime only imports modules.
  rmSync(join(outputDir, "bin"), { recursive: true, force: true });
  for (const entry of readdirSync(outputDir)) {
    if (entry.endsWith(".pth") || entry.startsWith("__editable__")) {
      throw new Error(
        `pythonCode(): ${entry} is an editable install, which fails in Lambda. Workspace packages must be installed as real files.`,
      );
    }
    if (entry.endsWith(".dist-info")) {
      keepRecordOfBundledFiles(outputDir, join(outputDir, entry, "RECORD"));
    }
  }
}

/**
 * Drops the lines of an installed package's RECORD whose file is not in the bundle, such as
 * the removed `bin/` scripts: their hashes would still carry the interpreter's path.
 */
function keepRecordOfBundledFiles(outputDir: string, record: string): void {
  if (!existsSync(record)) return;
  const lines = readFileSync(record, "utf8").split("\n");
  const kept = lines.filter((line) => {
    if (line.trim() === "") return false;
    // `path,hash,size`; a path with a comma is quoted (CSV).
    const path = line.startsWith('"') ? line.slice(1, line.indexOf('"', 1)) : line.split(",")[0];
    return path !== undefined && existsSync(resolve(outputDir, path));
  });
  if (kept.length !== lines.filter((line) => line.trim() !== "").length) {
    writeFileSync(record, `${kept.join("\n")}\n`);
  }
}

/**
 * Fails if an installed package's metadata (`*.dist-info`, where installers write paths)
 * contains the path of the checkout or of the bundle folder: the asset hash would change with
 * every checkout, and the pipeline would update the function on every run even when its code
 * did not change. It guards against a uv version that writes new install metadata.
 */
function checkNoLocalPaths(outputDir: string, paths: string[]): void {
  const needles = [...new Set(paths.flatMap((path) => [path, realpathSync(path)]))].map((path) =>
    Buffer.from(path),
  );
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const stats = lstatSync(full);
      if (stats.isDirectory()) {
        visit(full);
      } else if (stats.isFile()) {
        const content = readFileSync(full);
        const found = needles.find((needle) => content.includes(needle));
        if (found !== undefined) {
          throw new Error(
            `pythonCode(): ${relative(outputDir, full)} contains the local path ${found.toString()}, so the bundle's hash would change with the checkout folder. Report this to the Launchway maintainers.`,
          );
        }
      }
    }
  };
  for (const entry of readdirSync(outputDir)) {
    if (entry.endsWith(".dist-info")) visit(join(outputDir, entry));
  }
}

function hasRequirements(file: string): boolean {
  return readFileSync(file, "utf8")
    .split("\n")
    .some((line) => line.trim() !== "" && !line.trim().startsWith("#"));
}

function uv(cwd: string, args: string[], env: Record<string, string> = {}): string {
  try {
    return execFileSync("uv", args, {
      cwd,
      encoding: "utf8",
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr ?? String(error);
    throw new Error(
      `pythonCode(): uv ${args[0] === "pip" ? "pip install" : args[0]} failed:\n${stderr}`,
    );
  }
}

function findUp(start: string, file: string): string | undefined {
  let dir = isAbsolute(start) ? start : resolve(start);
  for (;;) {
    if (existsSync(join(dir, file))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}
