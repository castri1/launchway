/**
 * uv.lock: where every Python package comes from. The lockfile is read with a real TOML parser,
 * Python's own `tomllib` run through uv (which every Launchway repository has), so the check sees
 * exactly what uv sees. Only known shapes pass; anything else fails.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/** The only index Python packages may come from. */
export const PYPI = "https://pypi.org/simple";
/** The only host PyPI's files come from. */
export const PYPI_FILES = "files.pythonhosted.org";
/** Sources that are a folder of this repository: workspace members and path dependencies. */
const FOLDER_SOURCES: ReadonlySet<string> = new Set(["editable", "virtual", "directory"]);
const SHA256 = /^sha256:[0-9a-f]{64}$/;

/** Reads a TOML file into JSON (dates as strings), with Python's tomllib. */
const TOML_TO_JSON =
  "import json, sys, tomllib\njson.dump(tomllib.load(open(sys.argv[1], 'rb')), sys.stdout, default=str)";
/** A pinned Python version, as .python-version may give it: `3.15` or `3.15.2`. */
const PYTHON_VERSION = /^\d+\.\d{1,3}(?:\.\d{1,3})?$/;
/**
 * The one uv variable kept: where uv-managed Pythons are installed. It comes from the machine
 * or CI job (the end-to-end test sets it), never from the repository.
 */
const KEPT_UV_VARIABLES: ReadonlySet<string> = new Set(["UV_PYTHON_INSTALL_DIR"]);

/**
 * The Python version pinned in `.python-version`: its first line that isn't empty or a comment,
 * which must be a plain version. Throws with how to fix it.
 */
export function pinnedPython(text: string | undefined): string {
  if (text === undefined) {
    throw new Error(
      "needs .python-version next to it, with the Python version to read it with (for example 3.15): add it.",
    );
  }
  const line = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l !== "" && !l.startsWith("#"));
  if (line === undefined || !PYTHON_VERSION.test(line)) {
    throw new Error(
      ".python-version must start with a plain Python version, such as 3.15 or 3.15.2: write it so.",
    );
  }
  return line;
}

/**
 * The environment uv runs in: the caller's, without anything that points uv or Python at another
 * interpreter, environment or setting (VIRTUAL_ENV, UV_*, PYTHON*), and offline.
 */
export function uvEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    const upper = name.toUpperCase();
    if (upper === "VIRTUAL_ENV" || upper.startsWith("PYTHON")) continue;
    if (upper.startsWith("UV_") && !KEPT_UV_VARIABLES.has(upper)) continue;
    clean[name] = value;
  }
  return { ...clean, UV_OFFLINE: "1" };
}

/**
 * Reads uv.lock with Python's tomllib, through `uv run --no-config --no-project --offline
 * --no-python-downloads --python <.python-version> python -I`, from an empty temporary folder:
 * no project, no uv settings and no virtual environment of the repository, no network, and an
 * isolated Python. uv prefers its own managed Pythons for that version. Throws with how to fix it.
 *
 * This is not a sandbox: the check runs in the same CI job as the pull request's own code. It
 * guards against lockfile changes nobody reviews; changes to code are for the code owners to
 * review.
 */
export function readUvLock(
  root: string,
  file = "uv.lock",
  env: NodeJS.ProcessEnv = process.env,
): unknown {
  const versionFile = path.join(root, ".python-version");
  const python = pinnedPython(
    existsSync(versionFile) ? readFileSync(versionFile, "utf8") : undefined,
  );
  const cwd = mkdtempSync(path.join(tmpdir(), "launchway-check-uv-"));
  try {
    const result = spawnSync(
      "uv",
      [
        "run",
        "--no-config",
        "--no-project",
        "--offline",
        "--no-python-downloads",
        "--python",
        python,
        "python",
        "-I",
        "-c",
        TOML_TO_JSON,
        path.resolve(root, file),
      ],
      { cwd, encoding: "utf8", env: uvEnvironment(env), maxBuffer: 256 * 1024 * 1024 },
    );
    if (result.error !== undefined) {
      throw new Error(
        `can't run uv to read it (${result.error.message}). Install uv (https://docs.astral.sh/uv/), then run the check again.`,
      );
    }
    if (result.status !== 0) {
      const detail = (result.stderr || result.stdout).trim().split("\n").slice(-3).join(" ");
      throw new Error(
        `uv couldn't read it with Python ${python}'s tomllib (${detail}). If that Python is missing, run \`uv python install ${python}\`; if uv.lock is broken, run \`uv lock\`.`,
      );
    }
    return JSON.parse(result.stdout) as unknown;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True if `folder` (relative, as uv writes it) stays inside the repository. */
function isRepositoryFolder(folder: string): boolean {
  if (folder.includes("\\") || path.posix.isAbsolute(folder) || /^[A-Za-z]:/.test(folder)) {
    return false;
  }
  const normal = path.posix.normalize(folder);
  return normal !== ".." && !normal.startsWith("../");
}

/** True for a file URL on PyPI's file host: https, no port or credentials. */
export function isPypiFileUrl(url: unknown): boolean {
  if (typeof url !== "string" || !url.startsWith(`https://${PYPI_FILES}/`)) return false;
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === "https:" &&
      parsed.hostname === PYPI_FILES &&
      parsed.port === "" &&
      parsed.username === "" &&
      parsed.password === ""
    );
  } catch {
    return false;
  }
}

/** What is wrong with a registry package's files: `sdist` and `wheels`. */
function fileProblems(pkg: Record<string, unknown>): string[] {
  const files: [string, unknown][] = [];
  if (pkg.sdist !== undefined) files.push(["its sdist", pkg.sdist]);
  if (pkg.wheels !== undefined) {
    if (!Array.isArray(pkg.wheels)) return ["has wheels this check can't read"];
    pkg.wheels.forEach((wheel, i) => {
      files.push([`its wheel ${i + 1}`, wheel]);
    });
  }
  if (files.length === 0) return ["has no sdist or wheel with a hash"];
  const problems: string[] = [];
  for (const [label, entry] of files) {
    if (!isRecord(entry)) {
      problems.push(`has ${label} in a shape this check can't read`);
      continue;
    }
    if (!isPypiFileUrl(entry.url)) {
      const where = typeof entry.url === "string" ? `from ${entry.url}` : "without a URL";
      problems.push(`has ${label} ${where}, not https://${PYPI_FILES}/`);
    }
    if (typeof entry.hash !== "string" || !SHA256.test(entry.hash)) {
      problems.push(`has ${label} without a sha256 hash`);
    }
  }
  return problems;
}

/** What is wrong with one package, or [] if it comes from PyPI or a folder of the repository. */
function packageProblems(pkg: Record<string, unknown>): string[] {
  const source = pkg.source;
  if (source === undefined) return ["has no source"];
  if (!isRecord(source)) return ["has a source this check can't read"];
  const keys = Object.keys(source);
  if (keys.length !== 1) return [`has a source with ${keys.join(", ") || "no keys"}`];
  const kind = keys[0] as string;
  const location = source[kind];
  if (kind === "registry") {
    if (location !== PYPI) return [`comes from the index ${String(location)}`];
    return fileProblems(pkg);
  }
  if (FOLDER_SOURCES.has(kind)) {
    if (typeof location !== "string" || !isRepositoryFolder(location)) {
      return [`comes from ${String(location)}, outside the repository`];
    }
    if (pkg.sdist !== undefined || pkg.wheels !== undefined) {
      return ["is a folder of the repository but lists files to download"];
    }
    return [];
  }
  if (kind === "git") return [`comes from a git repository (${String(location)})`];
  if (kind === "url") return [`is downloaded from ${String(location)}`];
  if (kind === "path") return [`comes from a local file (${String(location)})`];
  return [`has a "${kind}" source`];
}

/** One problem per package (and per file) that comes neither from PyPI nor from the repository. */
export function checkUvLock(
  lock: unknown,
  file = "uv.lock",
): { packages: number; problems: string[] } {
  const fix = `Python packages must come from PyPI (${PYPI}, files on https://${PYPI_FILES}/ with a sha256 hash) or a folder of this repository: depend on PyPI's version instead.`;
  if (!isRecord(lock)) return { packages: 0, problems: [`${file}: is not a TOML table. ${fix}`] };
  const packages = lock.package ?? [];
  if (!Array.isArray(packages)) {
    return { packages: 0, problems: [`${file}: its package entries aren't a list. ${fix}`] };
  }
  const problems: string[] = [];
  packages.forEach((pkg, i) => {
    if (!isRecord(pkg) || typeof pkg.name !== "string") {
      problems.push(`${file}: package ${i + 1} has no name. ${fix}`);
      return;
    }
    const id = typeof pkg.version === "string" ? `${pkg.name} ${pkg.version}` : pkg.name;
    for (const problem of packageProblems(pkg)) problems.push(`${file}: ${id} ${problem}. ${fix}`);
  });
  return { packages: packages.length, problems };
}
