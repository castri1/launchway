// The preset's templates (files/): the tooling they share with this repository stays equal to
// it, they carry nothing only Launchway's repository has, and the preset's whole output for
// fixed answers is the committed snapshot, so every change to what new repositories get shows
// in a diff.
import {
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
import type { LaunchwayAnswers } from "@launchway/config";
import { describe, expect, it } from "vitest";
import { readCatalog } from "../shared/catalog.ts";
import { loadSources, presetFiles, RENDERED_FILES } from "./generator.ts";
import { fillTokens, readTemplates, TOKENS, type Tokens } from "./templates.ts";

const ROOT = path.resolve(import.meta.dirname, "../../../..");
const own = (file: string) => readFileSync(path.join(ROOT, file), "utf8");
const templates = readTemplates();

function template(file: string): string {
  const text = templates.get(file);
  if (text === undefined) throw new Error(`packages/nx/src/preset/files/ has no ${file}.template`);
  return text;
}

/**
 * Tooling that this repository and every new repository share, byte for byte: a change to one
 * must be made to the other in the same pull request.
 */
const SHARED_TOOLING: readonly string[] = [
  ".editorconfig",
  ".gitleaks.toml",
  ".node-version",
  ".python-version",
  "biome.json",
  "tsconfig.base.json",
  "lefthook.yml",
  "CLAUDE.md",
];

/**
 * Tooling a repository created with Launchway has, which Launchway's repository has only while it
 * also deploys with Launchway (platform/): compared byte for byte when it is there.
 */
const DEPLOYMENT_TOOLING: readonly string[] = ["platform/pipelines/scripts/install-toolchain.sh"];

/**
 * Launchway's Python libraries (launchway-common, launchway-flags): every new repository gets
 * this repository's `libs/py/` as it is, so Python code there can read feature flags. They are
 * not on PyPI; the templates are their copy, kept equal here.
 */
const PYTHON_LIBRARIES = "libs/py";
/** What tools write next to the libraries' sources, which no repository commits. */
const PYTHON_LEFTOVERS = /^(__pycache__|\.pytest_cache|\.ruff_cache|\.venv|.*\.egg-info|.*\.pyc)$/;

/** The files under a folder of this repository, relative to the repository, without leftovers. */
function ownFiles(folder: string): string[] {
  const dir = path.join(ROOT, folder);
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(ROOT, path.join(entry.parentPath, entry.name)))
    .filter((file) => !file.split(path.sep).some((part) => PYTHON_LEFTOVERS.test(part)))
    .map((file) => file.split(path.sep).join("/"))
    .sort();
}

/**
 * Catalog entries and devDependencies only this repository has: Launchway's own development
 * (verdaccio), and what only Launchway's packages use (@clack/prompts, for create-launchway and
 * `launchway github setup`), which a new repository gets through them, never on its own.
 */
const DEV_ONLY: readonly string[] = ["verdaccio", "@clack/prompts"];

/** Things only Launchway's own repository has, which no template may hold. */
const LAUNCHWAY_ONLY: readonly RegExp[] = [
  /\bpackages\/(?!\*)/,
  /(^|[\s`("'])dev\//m,
  /check:packages/,
  /pnpm e2e/,
  /packages:version/,
  /verdaccio/i,
  /docs\/design\.md/,
];

/** The file each token is filled in, and no other. */
const TOKEN_FILES: Readonly<Record<keyof Tokens, string>> = {
  name: "package.json",
  owners: ".github/CODEOWNERS",
  date: "docs/decisions/0001-record-architecture-decisions.md",
  version: "pnpm-workspace.yaml",
};

describe("tooling new repositories share with this repository", () => {
  it.each(SHARED_TOOLING)("%s is byte for byte this repository's", (file) => {
    expect(
      template(file),
      `${file} differs from packages/nx/src/preset/files/${file}.template: change both together`,
    ).toBe(own(file));
  });

  it.each(DEPLOYMENT_TOOLING)("%s is byte for byte this repository's, if it has one", (file) => {
    // The template's own checks are in "the templates' install-toolchain.sh" below.
    if (!existsSync(path.join(ROOT, file))) return;
    expect(
      template(file),
      `${file} differs from packages/nx/src/preset/files/${file}.template: change both together`,
    ).toBe(own(file));
  });

  const thirdParty = (entries: Iterable<[string, string]>) =>
    Object.fromEntries(
      [...entries]
        .filter(([name]) => !name.startsWith("@launchway/") && !DEV_ONLY.includes(name))
        .sort(([a], [b]) => a.localeCompare(b)),
    );

  it("pnpm-workspace.yaml: the catalog's third-party versions are this repository's", () => {
    const ours = readCatalog(own("pnpm-workspace.yaml"));
    const theirs = readCatalog(template("pnpm-workspace.yaml"));
    expect(thirdParty(theirs)).toEqual(thirdParty(ours));
    for (const name of DEV_ONLY) expect(theirs.has(name), name).toBe(false);
    // Launchway's packages: the same ones, each at the preset's version.
    const launchway = (catalog: Map<string, string>) =>
      [...catalog.keys()].filter((name) => name.startsWith("@launchway/")).sort();
    expect(launchway(theirs)).toEqual(launchway(ours));
    for (const name of launchway(theirs)) expect(theirs.get(name)).toBe("{{version}}");
  });

  it("package.json: the same toolchain and third-party tools as this repository", () => {
    const ours = JSON.parse(own("package.json"));
    const theirs = JSON.parse(template("package.json"));
    expect(theirs.packageManager).toBe(ours.packageManager);
    expect(theirs.engines).toEqual(ours.engines);
    expect(thirdParty(Object.entries(theirs.devDependencies))).toEqual(
      thirdParty(Object.entries(ours.devDependencies)),
    );
  });

  it("pyproject.toml: the same Python tools as this repository", () => {
    const tools = (text: string) => /^\[dependency-groups\]\n[\s\S]*?(?=^\[)/m.exec(text)?.[0];
    expect(tools(template("pyproject.toml"))).toBeDefined();
    expect(tools(template("pyproject.toml"))).toBe(tools(own("pyproject.toml")));
  });
});

describe("Launchway's Python libraries in new repositories", () => {
  const ours = ownFiles(PYTHON_LIBRARIES);
  const theirs = [...templates.keys()].filter((file) => file.startsWith(`${PYTHON_LIBRARIES}/`));

  it("are this repository's libs/py, file for file", () => {
    expect(ours.length).toBeGreaterThan(0);
    expect(
      theirs,
      `copy each file of libs/py to packages/nx/src/preset/files/libs/py/<file>.template, and remove the templates of files libs/py no longer has`,
    ).toEqual(ours);
  });

  it.each(ours)("%s is byte for byte this repository's", (file) => {
    expect(
      templates.get(file),
      `${file} differs from packages/nx/src/preset/files/${file}.template: change both together`,
    ).toBe(own(file));
  });

  it("are members of the uv workspace, and their modules first-party, as here", () => {
    const members = (text: string) =>
      [...(/^members = \[([^\]]*)\]/m.exec(text)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map(
        (m) => m[1],
      );
    const firstParty = (text: string) => /^known-first-party = .*$/m.exec(text)?.[0];
    const libraries = [...new Set(ours.map((file) => file.split("/").slice(0, 3).join("/")))];
    expect(members(template("pyproject.toml"))).toEqual(libraries);
    expect(members(own("pyproject.toml"))).toEqual(libraries);
    expect(firstParty(template("pyproject.toml"))).toBe(firstParty(own("pyproject.toml")));
  });
});

describe("the templates", () => {
  it("hold nothing only Launchway's repository has", () => {
    for (const [file, text] of templates) {
      // Launchway's documentation describes Launchway's repository, and says so at the top.
      if (file.startsWith("docs/launchway/")) continue;
      for (const pattern of LAUNCHWAY_ONLY) expect(text, file).not.toMatch(pattern);
    }
  });

  it("nx.json has no release settings, and no tsconfig references Launchway's sources", () => {
    expect(JSON.parse(template("nx.json")).release).toBeUndefined();
    for (const [file, text] of templates) {
      if (!/(^|\/)tsconfig[^/]*\.json$/.test(file)) continue;
      const references: { path: string }[] = JSON.parse(text).references ?? [];
      for (const { path: reference } of references) {
        expect(reference, file).not.toMatch(/(^|\/)packages\//);
      }
    }
  });

  it("fill each token in its own file only, and hold no other placeholder", () => {
    for (const [file, text] of templates) {
      for (const token of TOKENS) {
        expect(text.includes(`{{${token}}}`), `{{${token}}} in ${file}`).toBe(
          TOKEN_FILES[token] === file,
        );
      }
      // GitHub Actions expressions (`${{ … }}`) are the workflows' own.
      const other = [...text.matchAll(/(?<!\$)\{\{\s*([\w.-]+)\s*\}\}/g)].map((m) => m[0]);
      expect(
        other.filter((m) => !TOKENS.some((t) => m === `{{${t}}}`)),
        file,
      ).toEqual([]);
    }
  });

  it("leave the files rendered from the answers and Launchway's documents to the preset", () => {
    const { docs } = loadSources();
    for (const file of [...RENDERED_FILES, ...Object.keys(docs)]) {
      expect(templates.has(file), file).toBe(false);
    }
  });

  it("are all named <path>.template", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "launchway-templates-"));
    try {
      mkdirSync(path.join(dir, "a"));
      writeFileSync(path.join(dir, "a/.gitignore.template"), "x\n");
      expect([...readTemplates(dir)]).toEqual([["a/.gitignore", "x\n"]]);
      writeFileSync(path.join(dir, "a/package.json"), "{}\n");
      expect(() => readTemplates(dir)).toThrow(/package\.json is not named <path>\.template/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fillTokens fills the preset's tokens and leaves GitHub expressions alone", () => {
    const tokens = { name: "n", owners: "@o", date: "2026-01-01", version: "1.2.3" };
    const github = `\${{ github.sha }}`;
    expect(fillTokens(`{{name}} {{owners}} {{date}} {{version}} ${github}`, tokens)).toBe(
      `n @o 2026-01-01 1.2.3 ${github}`,
    );
  });
});

// The template of install-toolchain.sh runs in every new repository's pipelines, checked there
// by its own test (install-toolchain.test.ts); here it is checked against the templates'
// .node-version and packageManager, which it must pin.
describe("the templates' install-toolchain.sh", () => {
  const script = template("platform/pipelines/scripts/install-toolchain.sh");

  /** A `declare -A NAME=( [version]=hex … )` table of the script, by version. */
  function table(name: string): Map<string, string> {
    const block = new RegExp(`^declare -A ${name}=\\(\\n([\\s\\S]*?)^\\)$`, "m").exec(script)?.[1];
    if (block === undefined) throw new Error(`no table ${name} in install-toolchain.sh`);
    return new Map(
      [...block.matchAll(/^\s*\[([^\]]+)\]=(\S+)$/gm)].map((m) => [m[1] as string, m[2] as string]),
    );
  }

  it("pins a SHA256 for the Node.js version in .node-version", () => {
    const wanted = template(".node-version").trim().replace(/^v/, "");
    expect(wanted).toMatch(/^\d+\.\d+\.\d+$/);
    expect(table("NODE_SHA256").get(wanted)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("pins both pnpm SHA512s for the version in packageManager", () => {
    const manager: string = JSON.parse(template("package.json")).packageManager;
    const version = /^pnpm@(\d+\.\d+\.\d+)/.exec(manager)?.[1] as string;
    expect(version, `packageManager is "${manager}"`).toBeDefined();
    expect(table("PNPM_SHA512").get(version)).toMatch(/^[0-9a-f]{128}$/);
    expect(table("PNPM_EXE_SHA512").get(version)).toMatch(/^[0-9a-f]{128}$/);
  });

  it("is tested in every new repository", () => {
    expect(templates.has("platform/pipelines/scripts/install-toolchain.test.ts")).toBe(true);
  });
});

/** Fixed answers for the snapshot: placeholders and example.net addresses only. */
const SNAPSHOT_ANSWERS: LaunchwayAnswers = {
  name: "acme-platform",
  region: "eu-west-1",
  github: { owner: "acme", repo: "acme-platform" },
  devops: { account: "123456789012", alertEmail: "aws-devops@example.net" },
  environments: [
    { name: "staging", account: "234567890123", alertEmail: "aws-staging@example.net" },
    { name: "prod", alertEmail: "aws-prod@example.net", budgetUsd: 100 },
  ],
  codeowners: ["@acme/platform", "@jane"],
};

describe("the preset's output", () => {
  it("for fixed answers is the committed snapshot (fixtures/preset-output.txt)", async () => {
    // Launchway's design and decision records are left out: they come from docs/, whose own
    // diffs show their changes.
    const sources = loadSources();
    const files = presetFiles(SNAPSHOT_ANSWERS, sources, "1.2.3", "2026-01-01");
    const text = [...files]
      .filter(([file]) => !(file in sources.docs))
      .map(([file, content]) => `===== ${file} =====\n${content}`)
      .join("\n");
    // After an intended change: pnpm exec vitest run -u src/preset/templates.test.ts
    await expect(text).toMatchFileSnapshot("../../fixtures/preset-output.txt");
  });
});
