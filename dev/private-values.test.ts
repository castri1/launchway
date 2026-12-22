// Tests of the private-value rules of `pnpm check:packages` and dev/release/pack.ts
// (private-values.ts, tarball.ts, and the messages check-packages.ts makes of them). Run with
// `node --test`, as `pnpm check:packages` does.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { gzipSync } from "node:zlib";
import { requiresPrivateValues } from "./check-packages.ts";
import {
  BINARY_FILES,
  CheckFailure,
  childEnv,
  EXAMPLE_EMAIL_DOMAIN,
  githubOwner,
  launchwayRepository,
  PLACEHOLDER_ACCOUNTS,
  privateValueProblems,
  privateValuesFromEnv,
  type ScanRules,
  scanRules,
  scanTarball,
  scanText,
  sourceFields,
} from "./private-values.ts";
import { main as scanMain } from "./release/scan.ts";
import { readTar, readTarball, TarError } from "./tarball.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const REPOSITORY = "example-owner/launchway";
const RULES: ScanRules = { privateValues: [], repository: REPOSITORY, owner: "example-owner" };
const WHERE = "@launchway/demo (packages/demo)";
const quiet = () => {};

/** Fake values that stand for a deployment's: no rule but the exact list knows them. */
const ACCOUNT = "987654321098";
const ADDRESS = "ops@private-corp.dev";

const work = mkdtempSync(path.join(tmpdir(), "launchway-private-values-test-"));
after(() => rmSync(work, { recursive: true, force: true }));
let counter = 0;

function withValues(...values: string[]): ScanRules {
  return { ...RULES, privateValues: values };
}

/** Problems of one file of the package `demo`. */
function problemsOf(file: string, text: string, rules: ScanRules = RULES): string[] {
  return privateValueProblems(WHERE, "demo", file, text, rules);
}

/** A tarball made by the system's tar from real files: `files` under a package/ folder. */
function realTarball(files: Record<string, string | Buffer>, extra?: (dir: string) => void) {
  const dir = path.join(work, `real-${counter++}`);
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, "package", file)), { recursive: true });
    writeFileSync(path.join(dir, "package", file), content);
  }
  extra?.(dir);
  const tarball = path.join(dir, "demo.tgz");
  // COPYFILE_DISABLE: macOS's tar would add AppleDouble files (._*) for extended attributes.
  const result = spawnSync("tar", ["--format=ustar", "--no-xattrs", "-czf", tarball, "package"], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  assert.equal(result.status, 0, result.stderr);
  return { name: "@launchway/demo", folder: "demo", tarball };
}

interface Crafted {
  name?: string;
  flag?: string;
  content?: string | Buffer;
  /** Raw text for the size field (12 bytes), instead of the content's length in octal. */
  size?: string | Buffer;
  /** Breaks the checksum. */
  badChecksum?: boolean;
  /** The magic field, instead of "ustar". */
  magic?: string;
}

/** One header and its data blocks. */
function craftedEntry(entry: Crafted): Buffer {
  const content = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content ?? "");
  const header = Buffer.alloc(512);
  header.write(entry.name ?? "", 0, 100, "utf8");
  header.write("0000644\0", 100, "latin1");
  header.write("0000000\0", 108, "latin1");
  header.write("0000000\0", 116, "latin1");
  if (Buffer.isBuffer(entry.size)) entry.size.copy(header, 124);
  else
    header.write(entry.size ?? `${content.length.toString(8).padStart(11, "0")}\0`, 124, "latin1");
  header.write("00000000000\0", 136, "latin1");
  header.write(entry.flag ?? "0", 156, "latin1");
  header.write(entry.magic ?? "ustar\0", 257, "latin1");
  header.write("00", 263, "latin1");
  header.fill(" ", 148, 156);
  const sum = header.reduce((total, byte) => total + byte, 0) + (entry.badChecksum ? 1 : 0);
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  return Buffer.concat([header, content, Buffer.alloc((512 - (content.length % 512)) % 512)]);
}

/** A pax extended header with `records`. */
function pax(records: Record<string, string>): Crafted {
  const lines = Object.entries(records).map(([key, value]) => {
    const body = ` ${key}=${value}\n`;
    let length = body.length + 1;
    while (`${length}${body}`.length !== length) length++;
    return `${length}${body}`;
  });
  return { name: "PaxHeader", flag: "x", content: lines.join("") };
}

/** A tar written entry by entry, for entries `tar` won't make; `end` replaces the end blocks. */
function craftedTar(entries: Crafted[], end: Buffer = Buffer.alloc(1024)): Buffer {
  return Buffer.concat([...entries.map(craftedEntry), end]);
}

function craftedTarball(entries: Crafted[], end?: Buffer) {
  const file = path.join(work, `crafted-${counter++}.tgz`);
  writeFileSync(file, gzipSync(craftedTar(entries, end)));
  return { name: "@launchway/demo", folder: "demo", tarball: file };
}

describe("account IDs", () => {
  test("placeholders pass", () => {
    for (const id of PLACEHOLDER_ACCOUNTS) {
      assert.deepEqual(scanText(`account: "${id}",`, RULES), [], id);
    }
  });

  test("any other 12-digit number fails, with its line and without its value", () => {
    const problems = problemsOf("dist/config.js", `const a = 1;\nconst account = "${ACCOUNT}";\n`);
    assert.equal(problems.length, 1);
    assert.match(
      problems[0] as string,
      /^@launchway\/demo \(packages\/demo\): dist\/config\.js, line 2, contains a 12-digit number that is not a placeholder account ID/,
    );
    assert.ok(!(problems[0] as string).includes(ACCOUNT));
  });

  test("longer numbers and digits inside words are not account IDs", () => {
    assert.deepEqual(
      scanText("1000000000000 x987654321098 9876543210981 v987654321098", RULES),
      [],
    );
  });
});

describe("email addresses", () => {
  test("example and test domains pass", () => {
    const text = [
      "aws-devops@example.net",
      "a@example.com",
      "a@sub.example.org",
      "test@launchway.invalid",
      "jane@acme.io",
      "x@company.test",
      "x@host.localhost",
    ].join("\n");
    assert.deepEqual(scanText(text, RULES), []);
  });

  test("any other domain fails, without the address", () => {
    const problems = problemsOf("README.md", `Write to ${ADDRESS}.`);
    assert.equal(problems.length, 1);
    assert.match(
      problems[0] as string,
      /README\.md, line 1, contains an email address outside the example domains/,
    );
    assert.ok(!(problems[0] as string).includes("private-corp"));
    assert.ok(!(problems[0] as string).includes("ops@"));
  });
});

describe("LAUNCHWAY_PRIVATE_VALUES", () => {
  test("unset or empty: no values", () => {
    assert.deepEqual(privateValuesFromEnv({}), []);
    assert.deepEqual(privateValuesFromEnv({ LAUNCHWAY_PRIVATE_VALUES: "" }), []);
    assert.deepEqual(privateValuesFromEnv({ LAUNCHWAY_PRIVATE_VALUES: " \n , \n" }), []);
  });

  test("newline- or comma-separated, trimmed", () => {
    assert.deepEqual(
      privateValuesFromEnv({ LAUNCHWAY_PRIVATE_VALUES: "alpha, beta\ngamma\r\n,delta\n" }),
      ["alpha", "beta", "gamma", "delta"],
    );
  });

  test("a value found fails, case-insensitively, named by its position and never by its text", () => {
    const rules = withValues(
      ...privateValuesFromEnv({ LAUNCHWAY_PRIVATE_VALUES: "nothing-here\nSecretCorp" }),
    );
    const problems = problemsOf(
      "dist/index.js",
      "// one\n// two\nexport const team = 'secretcorp-platform';\n",
      rules,
    );
    assert.equal(problems.length, 1);
    assert.match(
      problems[0] as string,
      /dist\/index\.js, line 3, contains private value #2 of LAUNCHWAY_PRIVATE_VALUES/,
    );
    assert.ok(!(problems[0] as string).toLowerCase().includes("secretcorp"));
  });

  test("an account ID in the list is still reported by position only", () => {
    const problems = problemsOf("dist/a.js", `"${ACCOUNT}"`, withValues(ACCOUNT));
    assert.equal(problems.length, 2);
    for (const text of problems) assert.ok(!text.includes(ACCOUNT));
    assert.ok(
      problems.some((text) => text.includes("private value #1 of LAUNCHWAY_PRIVATE_VALUES")),
    );
  });
});

describe("encoding", () => {
  // "Compañía Señal" written precomposed (NFC) in the file and decomposed (NFD) in the list.
  const nfc = "Compañía Señal".normalize("NFC");
  const nfd = "COMPAÑÍA SEÑAL".normalize("NFD");

  test("a non-ASCII value matches a UTF-8 file, whatever the Unicode normalization", () => {
    assert.notEqual(nfc.toLowerCase(), nfd.toLowerCase());
    const rules = withValues(...privateValuesFromEnv({ LAUNCHWAY_PRIVATE_VALUES: nfd }));
    const pkg = realTarball({
      "package.json": JSON.stringify({ name: "@launchway/demo" }),
      "dist/notice.txt": `First line\nMade by ${nfc} for you.\n`,
    });
    const problems = scanTarball(pkg, rules);
    assert.equal(problems.length, 1, problems.join("\n"));
    assert.match(
      problems[0] as string,
      /dist\/notice\.txt, line 2, contains private value #1 of LAUNCHWAY_PRIVATE_VALUES/,
    );
    assert.ok(!(problems[0] as string).toLowerCase().includes("señal"));
  });

  test("a file that isn't UTF-8 text fails: UTF-16 with and without a BOM, a NUL byte", () => {
    assert.deepEqual(BINARY_FILES, []);
    const text = `Made by ${nfc}.`;
    const utf16 = Buffer.from(text, "utf16le");
    const pkg = realTarball({
      "a.txt": Buffer.concat([Buffer.from([0xff, 0xfe]), utf16]),
      "b.txt": utf16,
      "c.txt": "fine\0text",
      "d.txt": Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("UTF-8 with a BOM")]),
    });
    const problems = scanTarball(pkg, withValues(nfd));
    assert.equal(problems.length, 3, problems.join("\n"));
    for (const file of ["a.txt", "b.txt", "c.txt"]) {
      assert.ok(
        problems.some((text) => text.includes(`(${file}) is not UTF-8 text`)),
        `${file}: ${problems.join("\n")}`,
      );
    }
  });
});

describe("tarball entries", () => {
  test("are read from the tarball: names, types and contents", () => {
    const pkg = realTarball({ "a.txt": "hello", "dist/b.js": "x" });
    const entries = readTarball(pkg.tarball).filter((entry) => entry.type === "file");
    assert.deepEqual(entries.map((entry) => [entry.name, entry.content?.toString("utf8")]).sort(), [
      ["package/a.txt", "hello"],
      ["package/dist/b.js", "x"],
    ]);
  });

  test("a path holding a value fails by entry number, without the path", () => {
    const pkg = realTarball({ [`dist/${ACCOUNT}/config.js`]: "export {};\n" });
    const problems = scanTarball(pkg, withValues(ACCOUNT));
    assert.ok(problems.length >= 2, problems.join("\n"));
    assert.ok(
      problems.some((text) =>
        /the path of tarball entry #\d+ contains private value #1/.test(text),
      ),
    );
    for (const text of problems) assert.ok(!text.includes(ACCOUNT), text);
  });

  test("a symlink fails", () => {
    const pkg = realTarball({ "a.txt": "a" }, (dir) =>
      symlinkSync("/etc/hosts", path.join(dir, "package", "hosts")),
    );
    const problems = scanTarball(pkg, RULES);
    assert.equal(problems.length, 1, problems.join("\n"));
    assert.match(
      problems[0] as string,
      /entry #\d+ \(package\/hosts\) is a symlink, not a regular file or folder/,
    );
  });

  test("a hard link fails", () => {
    const pkg = realTarball({ "a.txt": "a" }, (dir) =>
      linkSync(path.join(dir, "package", "a.txt"), path.join(dir, "package", "b.txt")),
    );
    const problems = scanTarball(pkg, RULES);
    assert.equal(problems.length, 1, problems.join("\n"));
    assert.match(problems[0] as string, /is a hardlink, not a regular file or folder/);
  });

  test("a device or other special entry fails", () => {
    const problems = scanTarball(craftedTarball([{ name: "package/null", flag: "3" }]), RULES);
    assert.equal(problems.length, 1, problems.join("\n"));
    assert.match(problems[0] as string, /is a special entry \(tar type "3"\)/);
  });

  test("a path outside package/ fails", () => {
    for (const name of [
      "other/a.txt",
      "package/../a.txt",
      "/etc/a.txt",
      "package",
      "./package/a",
    ]) {
      const problems = scanTarball(craftedTarball([{ name, content: "a" }]), RULES);
      assert.ok(
        problems.some((text) => text.includes("is not under package/")),
        `${name}: ${problems.join("\n")}`,
      );
    }
    assert.deepEqual(
      scanTarball(craftedTarball([{ name: "package/a.txt", content: "a" }]), RULES),
      [],
    );
  });
});

describe("the GitHub owner", () => {
  const expected = sourceFields("demo", REPOSITORY);
  const manifest = { name: "@launchway/demo", ...expected };

  test("is the owner of repository in the root package.json", () => {
    assert.equal(githubOwner(REPOSITORY), "example-owner");
    assert.throws(() => githubOwner("not a repository"));
    assert.match(githubOwner(launchwayRepository(ROOT)), /^[A-Za-z0-9-]+$/);
  });

  test("may appear in repository, homepage and bugs while they are exactly as expected", () => {
    assert.deepEqual(problemsOf("package.json", JSON.stringify(manifest)), []);
    // Key order doesn't matter.
    const reordered = {
      ...manifest,
      repository: {
        directory: expected.repository.directory,
        url: expected.repository.url,
        type: expected.repository.type,
      },
    };
    assert.deepEqual(problemsOf("package.json", JSON.stringify(reordered)), []);
  });

  test("anywhere else in package.json fails", () => {
    const problems = problemsOf(
      "package.json",
      JSON.stringify({ ...manifest, description: "By Example-Owner." }),
    );
    assert.equal(problems.length, 1);
    assert.match(
      problems[0] as string,
      /package\.json \(laid out as JSON with 2 spaces, without repository, homepage, bugs/,
    );
    assert.match(problems[0] as string, /the GitHub owner "example-owner"/);
  });

  test("a source field that differs from the expected one is scanned like the rest", () => {
    for (const changed of [
      { homepage: "https://github.com/example-owner/launchway/tree/main/packages/other#readme" },
      { bugs: { url: "https://github.com/example-owner/launchway/issues", email: ADDRESS } },
      { repository: { ...expected.repository, directory: "packages/demo/../private" } },
    ]) {
      const problems = problemsOf("package.json", JSON.stringify({ ...manifest, ...changed }));
      assert.ok(problems.length >= 1, JSON.stringify(changed));
      for (const text of problems) assert.ok(!text.includes("private-corp"));
    }
    const field = problemsOf(
      "package.json",
      JSON.stringify({ ...manifest, homepage: `https://${ACCOUNT}.example.com` }),
      withValues(ACCOUNT),
    );
    assert.ok(
      field.some((text) => text.includes("private value #1")),
      field.join("\n"),
    );
  });

  test("and in any other file, as a whole name only", () => {
    assert.equal(problemsOf("README.md", "github.com/example-owner/launchway").length, 1);
    assert.deepEqual(scanText("example-owners my-example-owner example-owner2", RULES), []);
  });

  test("the rule holds in a tarball, through scanTarball (which pack.ts runs)", () => {
    const fine = realTarball({ "package.json": JSON.stringify(manifest) });
    assert.deepEqual(scanTarball(fine, RULES), []);
    const changed = realTarball({
      "package.json": JSON.stringify({ ...manifest, homepage: "https://github.com/example-owner" }),
    });
    const problems = scanTarball(changed, RULES);
    assert.equal(problems.length, 1, problems.join("\n"));
    assert.match(problems[0] as string, /without repository, bugs, which are Launchway's/);
  });
});

describe("requiring LAUNCHWAY_PRIVATE_VALUES", () => {
  test("pnpm check:packages requires it only with --require-private-values", () => {
    assert.equal(requiresPrivateValues(["--require-private-values"]), true);
    assert.equal(requiresPrivateValues(["--keep"]), false);
    assert.equal(requiresPrivateValues([]), false);
  });

  test("empty, when required: fails", () => {
    assert.throws(
      () => scanRules(REPOSITORY, true, { LAUNCHWAY_PRIVATE_VALUES: " \n" }, quiet),
      (error: unknown) =>
        error instanceof CheckFailure && /LAUNCHWAY_PRIVATE_VALUES is empty/.test(error.message),
    );
  });

  test("empty, locally: only says so", () => {
    const said: string[] = [];
    const rules = scanRules(REPOSITORY, false, {}, (text) => said.push(text));
    assert.deepEqual(rules, RULES);
    assert.match(said.join("\n"), /LAUNCHWAY_PRIVATE_VALUES is not set/);
  });

  test("set: checked, and taken out of the environment once read", () => {
    const env: NodeJS.ProcessEnv = {
      LAUNCHWAY_PRIVATE_VALUES: `${ACCOUNT}\nSecretCorp`,
      HOME: "/h",
    };
    const said: string[] = [];
    const rules = scanRules(REPOSITORY, true, env, (text) => said.push(text));
    assert.deepEqual(rules.privateValues, [ACCOUNT, "SecretCorp"]);
    assert.deepEqual(env, { HOME: "/h" });
    assert.ok(!said.join("\n").includes("SecretCorp"));
    const problems = problemsOf("dist/a.js", "const team = 'secretcorp';", rules);
    assert.equal(problems.length, 1);
    assert.match(problems[0] as string, /private value #2 of LAUNCHWAY_PRIVATE_VALUES/);
  });

  test("no command the checks run gets it", () => {
    const base = { PATH: "/bin", LAUNCHWAY_PRIVATE_VALUES: "x" };
    assert.deepEqual(childEnv({ CI: "1" }, base), { PATH: "/bin", CI: "1" });
    assert.deepEqual(childEnv({ LAUNCHWAY_PRIVATE_VALUES: "y" }, { PATH: "/bin" }), {
      PATH: "/bin",
    });
    const source = readFileSync(path.join(ROOT, "dev/check-packages.ts"), "utf8");
    // Every command goes through run(), whose environment is childEnv().
    assert.equal([...source.matchAll(/spawnSync\(/g)].length, 1);
    assert.match(source, /env: childEnv\(env\),/);
  });

  /** Runs a dev script with the variable unset, as a release whose secret is missing would. */
  function runWithout(args: readonly string[]) {
    const { LAUNCHWAY_PRIVATE_VALUES: _unset, ...rest } = process.env;
    return spawnSync(process.execPath, args, {
      cwd: ROOT,
      encoding: "utf8",
      env: rest,
      timeout: 60_000,
    });
  }

  test("pnpm check:packages --require-private-values stops before building", () => {
    const result = runWithout([
      path.join(ROOT, "dev/check-packages.ts"),
      "--require-private-values",
    ]);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /LAUNCHWAY_PRIVATE_VALUES is empty/);
    assert.doesNotMatch(result.stdout, /building/);
  });

  test("dev/release/pack.ts never reads it, and keeps it from what it runs", () => {
    const source = readFileSync(path.join(ROOT, "dev/release/pack.ts"), "utf8");
    assert.match(source, /delete process\.env\[PRIVATE_VALUES_VARIABLE\];/);
    assert.match(source, /scanRules\(launchwayRepository\(\), false, \{\}, /);
    assert.doesNotMatch(source, /process\.env\.LAUNCHWAY_PRIVATE_VALUES|privateValuesFromEnv/);
  });
});

describe("dev/release/scan.ts, publish.yml's scan job", () => {
  const repository = launchwayRepository(ROOT);
  const owner = githubOwner(repository);
  const folder = (dir: string, files: Record<string, Buffer>) => {
    mkdirSync(dir, { recursive: true });
    for (const [file, bytes] of Object.entries(files)) writeFileSync(path.join(dir, file), bytes);
    return dir;
  };
  const demo = (files: Record<string, string>) =>
    gzipSync(
      craftedTar([
        {
          name: "package/package.json",
          content: JSON.stringify({ name: "@launchway/demo", ...sourceFields("demo", repository) }),
        },
        ...Object.entries(files).map(([name, content]) => ({ name: `package/${name}`, content })),
      ]),
    );
  const quietly = <T>(run: () => T): T => {
    const { log, error } = console;
    console.log = () => {};
    console.error = () => {};
    try {
      return run();
    } finally {
      console.log = log;
      console.error = error;
    }
  };

  test("requires the values", () => {
    const dir = folder(path.join(work, "scan-empty"), { "demo.tgz": demo({ "a.js": "x" }) });
    assert.equal(
      quietly(() => scanMain(["--tarballs", dir], {})),
      1,
    );
    assert.equal(
      quietly(() => scanMain(["--tarballs", dir], { LAUNCHWAY_PRIVATE_VALUES: "\n" })),
      1,
    );
  });

  test("passes clean tarballs, fails one with a value, and takes the values out of env", () => {
    const clean = folder(path.join(work, "scan-clean"), { "demo.tgz": demo({ "a.js": "x" }) });
    const env: NodeJS.ProcessEnv = { LAUNCHWAY_PRIVATE_VALUES: "SecretCorp" };
    assert.equal(
      quietly(() => scanMain(["--tarballs", clean], env)),
      0,
    );
    assert.equal(env.LAUNCHWAY_PRIVATE_VALUES, undefined);
    const dirty = folder(path.join(work, "scan-dirty"), {
      "demo.tgz": demo({ "a.js": "const team = 'secretcorp';" }),
    });
    const result = spawnSync(
      process.execPath,
      [path.join(ROOT, "dev/release/scan.ts"), "--tarballs", dirty],
      {
        cwd: ROOT,
        encoding: "utf8",
        env: { ...process.env, LAUNCHWAY_PRIVATE_VALUES: "SecretCorp" },
      },
    );
    assert.equal(result.status, 1, result.stderr);
    assert.match(
      result.stderr,
      /a\.js, line 1, contains private value #1 of LAUNCHWAY_PRIVATE_VALUES/,
    );
    assert.doesNotMatch(`${result.stdout}${result.stderr}`.toLowerCase(), /secretcorp/);
    assert.ok(owner.length > 0);
  });

  test("fails a folder with no tarball, or with anything else", () => {
    const env = () => ({ LAUNCHWAY_PRIVATE_VALUES: "SecretCorp" });
    const none = folder(path.join(work, "scan-none"), {});
    assert.equal(
      quietly(() => scanMain(["--tarballs", none], env())),
      1,
    );
    const other = folder(path.join(work, "scan-other"), {
      "demo.tgz": demo({ "a.js": "x" }),
      "notes.txt": Buffer.from("x"),
    });
    assert.equal(
      quietly(() => scanMain(["--tarballs", other], env())),
      1,
    );
  });

  test("runs only Node.js built-ins: scan.ts, private-values.ts and tarball.ts", () => {
    for (const file of ["dev/release/scan.ts", "dev/private-values.ts", "dev/tarball.ts"]) {
      const source = readFileSync(path.join(ROOT, file), "utf8");
      for (const [, specifier] of source.matchAll(/^import [^;]*? from "([^"]+)";$/gms)) {
        assert.ok(
          specifier?.startsWith("node:") ||
            ["../private-values.ts", "../tarball.ts", "./tarball.ts"].includes(specifier as string),
          `${file} imports ${specifier}`,
        );
      }
      assert.doesNotMatch(source, /\bimport\(|require\(/, file);
    }
  });

  test("publish.yml: the secret only on the scan step of a scan job that builds nothing", () => {
    const workflow = readFileSync(path.join(ROOT, ".github/workflows/publish.yml"), "utf8");
    const line = `          LAUNCHWAY_PRIVATE_VALUES: \${{ secrets.LAUNCHWAY_PRIVATE_VALUES }}`;
    const uses = [...workflow.matchAll(/^.*LAUNCHWAY_PRIVATE_VALUES.*$/gm)]
      .map((m) => m[0])
      .filter((text) => !text.trimStart().startsWith("#"));
    assert.deepEqual(uses, [line]);
    const job = (name: string) => {
      const start = workflow.indexOf(`\n  ${name}:\n`);
      assert.ok(start > 0, name);
      const end = workflow.slice(start + 1).search(/\n {2}[a-z-]+:\n/);
      return end === -1 ? workflow.slice(start) : workflow.slice(start, start + 1 + end);
    };
    const scan = job("scan");
    assert.match(scan, /\n {4}needs: verify\n/);
    assert.match(job("publish"), /\n {4}needs: scan\n/);
    const step = 'run: node dev/release/scan.ts --tarballs "$RUNNER_TEMP/launchway-tarballs"\n';
    assert.ok(scan.endsWith(`env:\n${line}\n        ${step}`), scan);
    // Nothing installed or built in the scan job.
    const runs = [...scan.matchAll(/run: (.*)$/gm)].map((m) => m[1]);
    assert.deepEqual(runs, [
      'node dev/release/scan.ts --tarballs "$RUNNER_TEMP/launchway-tarballs"',
    ]);
    for (const forbidden of [/pnpm/, /\bnpm /, /setup-uv/, /^\s+cache:/m]) {
      assert.doesNotMatch(scan, forbidden);
    }
    assert.ok(!job("verify").includes("LAUNCHWAY_PRIVATE_VALUES: $"));
  });
});

describe("dev/tarball.ts fails closed", () => {
  const file = { name: "package/a.txt", content: "a" };
  const throws = (tar: Buffer, message: RegExp) =>
    assert.throws(
      () => readTar(tar),
      (error: unknown) => error instanceof TarError && message.test(error.message),
    );

  test("reads a well-formed archive", () => {
    assert.deepEqual(
      readTar(craftedTar([file])).map((entry) => [
        entry.name,
        entry.type,
        entry.content?.toString(),
      ]),
      [["package/a.txt", "file", "a"]],
    );
  });

  test("numbers: only octal digits between NULs and spaces", () => {
    throws(craftedTar([{ ...file, size: "0000000001x\0" }]), /size field .* not an octal number/);
    throws(craftedTar([{ ...file, size: "\0".repeat(12) }]), /size field/);
    const base256 = Buffer.alloc(12);
    base256[0] = 0x80;
    base256[11] = 1;
    throws(craftedTar([{ ...file, size: base256 }]), /size field/);
    assert.equal(
      readTar(craftedTar([{ ...file, size: " 1 \0        " }]))[0]?.content?.toString(),
      "a",
    );
  });

  test("checksum and magic", () => {
    throws(craftedTar([{ ...file, badChecksum: true }]), /checksum is wrong/);
    throws(craftedTar([{ ...file, magic: "xxxxx\0" }]), /not a ustar header/);
  });

  test("pax: path and size honoured, times allowed, anything else thrown", () => {
    const entries = readTar(
      craftedTar([
        pax({ path: "package/long/name.txt", mtime: "1700000000.5" }),
        { name: "package/short", content: "abc" },
        pax({ size: "2" }),
        { name: "package/sized", content: "xy", size: "00000000077\0" },
      ]),
    );
    assert.deepEqual(
      entries.map((entry) => [entry.name, entry.content?.toString()]),
      [
        ["package/long/name.txt", "abc"],
        ["package/sized", "xy"],
      ],
    );
    for (const key of [
      "linkpath",
      "uname",
      "SCHILY.xattr.user.note",
      "LIBARCHIVE.xattr.x",
      "GNU.sparse.size",
      "charset",
    ]) {
      throws(craftedTar([pax({ [key]: "v" }), file]), new RegExp(`"${key.replace(/\./g, "\\.")}"`));
    }
    throws(craftedTar([pax({ size: "x" }), file]), /"size"/);
    throws(
      craftedTar([{ name: "PaxHeader", flag: "x", content: "99 path=a\n" }, file]),
      /malformed/,
    );
    throws(craftedTar([pax({ path: "package/a" })]), /not followed by an entry/);
  });

  test("GNU long names honoured; long link names and global headers thrown", () => {
    const entries = readTar(
      craftedTar([
        { name: "././@LongLink", flag: "L", content: "package/a-very-long-name\0" },
        file,
      ]),
    );
    assert.equal(entries[0]?.name, "package/a-very-long-name");
    throws(craftedTar([{ name: "././@LongLink", flag: "K", content: "x\0" }, file]), /"K" header/);
    throws(craftedTar([{ name: "pax_global_header", flag: "g", content: "" }, file]), /"g" header/);
  });

  test("the end: two zero blocks, nothing but zeros after; no entries; cut short", () => {
    throws(craftedTar([file], Buffer.alloc(0)), /does not end with two zero blocks/);
    throws(craftedTar([file], Buffer.alloc(512)), /single zero block/);
    throws(
      craftedTar([file], Buffer.concat([Buffer.alloc(1024), Buffer.from("x")])),
      /data after its end/,
    );
    assert.equal(readTar(craftedTar([file], Buffer.alloc(10240))).length, 1);
    throws(craftedTar([]), /no entries/);
    throws(craftedTar([file]).subarray(0, 600), /cut short/);
  });

  test("a tarball that fails to read fails the scan", () => {
    const problems = scanTarball(craftedTarball([{ ...file, badChecksum: true }]), RULES);
    assert.equal(problems.length, 1);
    assert.match(
      problems[0] as string,
      /the tarball could not be read: a header's checksum is wrong/,
    );
  });
});

describe("one copy of the rules", () => {
  test("packages/nx's preset test uses the same placeholders and example domains", () => {
    const source = readFileSync(
      path.join(ROOT, "packages/nx/src/preset/generator.test.ts"),
      "utf8",
    );
    const list = /const PLACEHOLDER_ACCOUNTS: readonly string\[\] = \[([\s\S]*?)\];/.exec(source);
    assert.ok(list, "generator.test.ts has PLACEHOLDER_ACCOUNTS");
    assert.deepEqual(
      [...(list[1] as string).matchAll(/"(\d{12})"/g)].map((m) => m[1]),
      PLACEHOLDER_ACCOUNTS,
    );
    const domain = /const EXAMPLE_EMAIL_DOMAIN =\s*(\/.*\/);/.exec(source);
    assert.equal(domain?.[1], EXAMPLE_EMAIL_DOMAIN.toString());
  });

  test("dev/ imports nothing from a deployment (platform/ or domains/)", () => {
    const files = readdirSync(import.meta.dirname, { recursive: true, encoding: "utf8" }).filter(
      (file) => file.endsWith(".ts") && !file.split(path.sep).includes("node_modules"),
    );
    for (const file of files) {
      const text = readFileSync(path.join(import.meta.dirname, file), "utf8");
      assert.doesNotMatch(
        text,
        /from\s+["'](\.\.\/)+(platform|domains)\//,
        `dev/${file} imports from platform/ or domains/`,
      );
    }
  });
});
