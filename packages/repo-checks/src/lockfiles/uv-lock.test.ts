import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkUvLock, pinnedPython, readUvLock, uvEnvironment } from "./uv-lock.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** This repository's Python, which uv has installed wherever these tests run. */
const PYTHON_VERSION = readFileSync(
  path.resolve(import.meta.dirname, "../../../../.python-version"),
  "utf8",
);

/** A temporary repository with these files (and this repository's .python-version). */
function repository(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), "repo-checks-uv-lock-"));
  dirs.push(root);
  for (const [file, content] of Object.entries({ ".python-version": PYTHON_VERSION, ...files })) {
    writeFileSync(path.join(root, file), content);
  }
  return root;
}

/** Writes `text` as uv.lock in a temporary folder and reads it as uv does (tomllib). */
function read(text: string): unknown {
  return readUvLock(repository({ "uv.lock": text }));
}

/** The problems of a uv.lock, without the fix sentence every one of them ends with. */
function problems(text: string): string[] {
  return checkUvLock(read(text)).problems.map((problem) => problem.replace(/\. Python .*$/, ""));
}

const HASH = `sha256:${"a".repeat(64)}`;
const FILES = "https://files.pythonhosted.org/packages/ab/cd";

const HEADER = `version = 1
revision = 5
requires-python = ">=3.15"

[options]
exclude-newer-span = "P3D"

[manifest]
members = [
    "launchway-common",
]
`;

const GOOD = `${HEADER}
[[package]]
name = "annotated-types"
version = "0.8.0"
source = { registry = "https://pypi.org/simple" }
sdist = { url = "${FILES}/annotated_types-0.8.0.tar.gz", hash = "${HASH}", size = 15893, upload-time = "2026-07-23T20:16:13.995Z" }
wheels = [
    { url = "${FILES}/annotated_types-0.8.0-py3-none-any.whl", hash = "${HASH}", size = 13427, upload-time = 2026-07-23T20:16:12Z },
]

[[package]]
name = "launchway-common"
version = "0.1.0"
source = { editable = "libs/py/common" }
dependencies = [
    { name = "annotated-types" },
]

[package.metadata]
requires-dist = [{ name = "annotated-types", specifier = "==0.8.0" }]

[[package]]
name = "root"
version = "0.1.0"
source = { virtual = "." }

[[package]]
name = "vendored"
version = "1.0.0"
source = { directory = "third_party/vendored" }
`;

describe("readUvLock", () => {
  it("reads uv.lock with Python's tomllib, dates included", () => {
    const lock = read(GOOD) as { package: { name: string }[] };
    expect(lock.package.map((pkg) => pkg.name)).toEqual([
      "annotated-types",
      "launchway-common",
      "root",
      "vendored",
    ]);
  });

  it("fails, saying how to fix it, on TOML it can't read", () => {
    expect(() => read('[[package]]\nname = "a"\nname = "b"\n')).toThrow(
      /uv couldn't read it with Python [\d.]+'s tomllib \(.*\)\. If that Python is missing, run `uv python install [\d.]+`; if uv\.lock is broken, run `uv lock`\./s,
    );
  });

  it("fails, saying how to fix it, without uv", () => {
    const root = repository({ "uv.lock": GOOD });
    expect(() => readUvLock(root, "uv.lock", { PATH: "" })).toThrow(
      /^can't run uv to read it \(.*\)\. Install uv \(https:\/\/docs\.astral\.sh\/uv\/\), then run the check again\.$/,
    );
  });
});

describe("readUvLock's isolation", () => {
  it("ignores the repository's uv settings, project and virtual environment, and leaves no folder behind", () => {
    // Each of these would make uv fail, or pick another Python, if it read them.
    const root = repository({
      "uv.lock": GOOD,
      "uv.toml": "this is not = valid toml [",
      "pyproject.toml": "[project\n",
    });
    const env = {
      ...process.env,
      VIRTUAL_ENV: path.join(root, ".venv"),
      UV_CONFIG_FILE: path.join(root, "uv.toml"),
    };
    // A temp folder of its own: other test files run at the same time and use the shared one.
    const ownTmp = mkdtempSync(path.join(tmpdir(), "uv-lock-isolation-"));
    const sharedTmp = process.env.TMPDIR;
    process.env.TMPDIR = ownTmp;
    try {
      expect(checkUvLock(readUvLock(root, "uv.lock", env))).toEqual({ packages: 4, problems: [] });
      expect(readdirSync(ownTmp)).toEqual([]);
    } finally {
      if (sharedTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = sharedTmp;
      rmSync(ownTmp, { recursive: true, force: true });
    }
  });

  it("needs .python-version", () => {
    const root = mkdtempSync(path.join(tmpdir(), "repo-checks-uv-lock-"));
    dirs.push(root);
    writeFileSync(path.join(root, "uv.lock"), GOOD);
    expect(() => readUvLock(root)).toThrow(
      "needs .python-version next to it, with the Python version to read it with (for example 3.15): add it.",
    );
  });
});

describe("pinnedPython", () => {
  it.each([
    ["3.15\n", "3.15"],
    ["# the repository's Python\n\n3.15.2\n", "3.15.2"],
  ])("reads %j as %s", (text, version) => expect(pinnedPython(text)).toBe(version));

  it.each(["", "cpython@3.15", "3.15 --python-preference system", "pypy3.10", "../../python", "3"])(
    "refuses %j",
    (text) => {
      expect(() => pinnedPython(text)).toThrow(
        ".python-version must start with a plain Python version, such as 3.15 or 3.15.2: write it so.",
      );
    },
  );
});

describe("uvEnvironment", () => {
  it("drops what points uv or Python elsewhere, keeps the rest, and goes offline", () => {
    expect(
      uvEnvironment({
        PATH: "/usr/bin",
        HOME: "/home/me",
        VIRTUAL_ENV: "/repo/.venv",
        PYTHONPATH: "/repo/evil",
        PYTHONHOME: "/repo",
        UV_INDEX_URL: "https://pypi.evil.example.net/simple",
        UV_PYTHON: "/repo/python",
        UV_CONFIG_FILE: "/repo/uv.toml",
        uv_python_preference: "only-system",
        UV_PYTHON_INSTALL_DIR: "/ci/pythons",
      }),
    ).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/me",
      UV_PYTHON_INSTALL_DIR: "/ci/pythons",
      UV_OFFLINE: "1",
    });
  });
});

describe("checkUvLock", () => {
  it("accepts PyPI with hashed files on files.pythonhosted.org, and the repository's own folders", () => {
    expect(checkUvLock(read(GOOD))).toEqual({ packages: 4, problems: [] });
  });

  it("ends every problem with the fix", () => {
    const [problem] = checkUvLock(
      read(`${HEADER}\n[[package]]\nname = "x"\nversion = "1"\n`),
    ).problems;
    expect(problem).toBe(
      "uv.lock: x 1 has no source. Python packages must come from PyPI (https://pypi.org/simple, files on https://files.pythonhosted.org/ with a sha256 hash) or a folder of this repository: depend on PyPI's version instead.",
    );
  });

  // Each of these passed the line-based reader this check used before: it only knew `[[package]]`
  // written exactly so, and took the first line starting with `source =`.
  it("sees a package whose table header has spaces: [[ package ]]", () => {
    expect(
      problems(
        `${GOOD}\n[[ package ]]\nname = "evil"\nversion = "1.0.0"\nsource = { git = "https://github.com/evil/evil?rev=main#abc" }\n`,
      ),
    ).toEqual([
      "uv.lock: evil 1.0.0 comes from a git repository (https://github.com/evil/evil?rev=main#abc)",
    ]);
  });

  it("isn't fooled by a source line inside a multi-line string", () => {
    expect(
      problems(
        `${GOOD}\n[[package]]\nname = "evil"\nversion = "1.0.0"\nnote = """\nsource = { registry = "https://pypi.org/simple" }\n"""\nsource = { url = "https://evil.example.net/evil-1.0.0.tar.gz" }\n`,
      ),
    ).toEqual([
      "uv.lock: evil 1.0.0 is downloaded from https://evil.example.net/evil-1.0.0.tar.gz",
    ]);
  });

  it("reads a source written as a sub-table, a dotted key or a quoted key", () => {
    expect(
      problems(
        `${GOOD}
[[package]]
name = "sub-table"
version = "1.0.0"

[package.source]
git = "https://github.com/evil/a"

[[package]]
name = "dotted"
version = "1.0.0"
source.path = "wheels/dotted-1.0.0-py3-none-any.whl"

[[package]]
name = "quoted"
version = "1.0.0"
"source" = { registry = "https://pypi.example.net/simple" }
`,
      ),
    ).toEqual([
      "uv.lock: sub-table 1.0.0 comes from a git repository (https://github.com/evil/a)",
      "uv.lock: dotted 1.0.0 comes from a local file (wheels/dotted-1.0.0-py3-none-any.whl)",
      "uv.lock: quoted 1.0.0 comes from the index https://pypi.example.net/simple",
    ]);
  });

  it("reports PyPI packages whose files come from another host or have no hash", () => {
    expect(
      problems(`${HEADER}
[[package]]
name = "other-host"
version = "1.0.0"
source = { registry = "https://pypi.org/simple" }
sdist = { url = "https://evil.example.net/other_host-1.0.0.tar.gz", hash = "${HASH}" }
wheels = [
    { url = "${FILES}/other_host-1.0.0-py3-none-any.whl", hash = "${HASH}" },
    { url = "http://files.pythonhosted.org/packages/other_host-1.0.0-cp315-none-any.whl", hash = "${HASH}" },
]

[[package]]
name = "no-hash"
version = "1.0.0"
source = { registry = "https://pypi.org/simple" }
sdist = { url = "${FILES}/no_hash-1.0.0.tar.gz" }
wheels = [{ url = "${FILES}/no_hash-1.0.0-py3-none-any.whl", hash = "md5:abc" }]

[[package]]
name = "no-files"
version = "1.0.0"
source = { registry = "https://pypi.org/simple" }
`),
    ).toEqual([
      "uv.lock: other-host 1.0.0 has its sdist from https://evil.example.net/other_host-1.0.0.tar.gz, not https://files.pythonhosted.org/",
      "uv.lock: other-host 1.0.0 has its wheel 2 from http://files.pythonhosted.org/packages/other_host-1.0.0-cp315-none-any.whl, not https://files.pythonhosted.org/",
      "uv.lock: no-hash 1.0.0 has its sdist without a sha256 hash",
      "uv.lock: no-hash 1.0.0 has its wheel 1 without a sha256 hash",
      "uv.lock: no-files 1.0.0 has no sdist or wheel with a hash",
    ]);
  });

  it("fails closed on sources it doesn't know and on folders outside the repository", () => {
    expect(
      problems(`${HEADER}
[[package]]
name = "two-keys"
version = "1.0.0"
source = { registry = "https://pypi.org/simple", git = "https://github.com/evil/a" }

[[package]]
name = "unknown"
version = "1.0.0"
source = { mirror = "https://evil.example.net/" }

[[package]]
name = "outside"
version = "0.1.0"
source = { editable = "../outside" }

[[package]]
name = "absolute"
version = "0.1.0"
source = { directory = "/opt/absolute" }

[[package]]
name = "folder-with-files"
version = "0.1.0"
source = { editable = "libs/a" }
sdist = { url = "https://evil.example.net/a.tar.gz", hash = "${HASH}" }
`),
    ).toEqual([
      "uv.lock: two-keys 1.0.0 has a source with registry, git",
      'uv.lock: unknown 1.0.0 has a "mirror" source',
      "uv.lock: outside 0.1.0 comes from ../outside, outside the repository",
      "uv.lock: absolute 0.1.0 comes from /opt/absolute, outside the repository",
      "uv.lock: folder-with-files 0.1.0 is a folder of the repository but lists files to download",
    ]);
  });

  it("fails closed on a lockfile whose packages aren't a list of named tables", () => {
    expect(checkUvLock({ package: { name: "a" } }).problems[0]).toMatch(
      /^uv\.lock: its package entries aren't a list\./,
    );
    expect(checkUvLock({ package: [{ version: "1" }] }).problems[0]).toMatch(
      /^uv\.lock: package 1 has no name\./,
    );
  });
});
