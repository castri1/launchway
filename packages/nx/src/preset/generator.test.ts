import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  configFromAnswers,
  type EnvironmentConfig,
  isProduction,
  type LaunchwayAnswers,
  needsApproval,
} from "@launchway/config";
import type { Tree } from "@nx/devkit";
import { createTree } from "@nx/devkit/testing";
import { afterAll, describe, expect, it } from "vitest";
import presetGenerator, { presetVersion } from "./generator.ts";

const work = mkdtempSync(path.join(tmpdir(), "launchway-preset-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

/**
 * The 12-digit numbers Launchway's code and tests use as account IDs: placeholders, never a real
 * account. Any other 12-digit number in a new repository fails the test below.
 *
 * The same list and EXAMPLE_EMAIL_DOMAIN are in dev/private-values.ts, for `pnpm check:packages`;
 * a package's tests import only from packages, so this is a copy, which dev/private-values.test.ts
 * keeps equal. Change both together.
 */
const PLACEHOLDER_ACCOUNTS: readonly string[] = [
  "000000000000",
  "111111111111",
  "222222222222",
  "333333333333",
  "444444444444",
  "555555555555",
  "888888888888",
  "999999999999",
  "123456789012",
  "234567890123",
  "345678901234",
  "456789012345",
  "567890123456",
  "210987654321",
  "100000000001",
  "200000000000",
  "200000000001",
  "200000000002",
  "200000000003",
  "300000000003",
];

/** Email domains reserved for examples and tests (RFC 2606), and the ones the tests use. */
const EXAMPLE_EMAIL_DOMAIN =
  /(^|\.)(example\.(com|net|org)|acme\.io|company\.test)$|\.(test|example|invalid|localhost)$/;

/**
 * Fails on any account ID that isn't a placeholder and any email address outside the example
 * domains: a new repository carries only the answers' values, and no one else's.
 */
function expectNoRealValues(tree: Tree) {
  for (const file of allFiles(tree)) {
    const text = read(tree, file);
    for (const [id] of text.matchAll(/(?<![0-9A-Za-z])\d{12}(?![0-9A-Za-z])/g)) {
      expect(PLACEHOLDER_ACCOUNTS, `${file} contains the account ID ${id}`).toContain(id);
    }
    for (const [address, domain] of text.matchAll(
      /[A-Za-z0-9._%+-]+@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})\b/g,
    )) {
      expect(
        (domain as string).toLowerCase(),
        `${file} contains the email address ${address}`,
      ).toMatch(EXAMPLE_EMAIL_DOMAIN);
    }
  }
}

const TWO: LaunchwayAnswers = {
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

const FOUR: LaunchwayAnswers = {
  name: "four-envs",
  region: "us-east-2",
  github: { owner: "acme", repo: "four-envs", ids: { owner: 1001, repo: 2002 } },
  devops: { account: "100000000001", alertEmail: "devops@example.net", budgetUsd: 30 },
  environments: ["dev", "qa", "staging", "prod"].map((name, i) => ({
    name,
    account: `20000000000${i}`,
    alertEmail: `aws-${name}@example.net`,
  })),
  codeowners: ["@acme/platform"],
};

/** Prose with its line breaks as spaces: the rendered Markdown is wrapped to fit. */
const flat = (text: string) => text.replace(/\s+/g, " ");

let counter = 0;
function answersFile(answers: unknown): string {
  const file = path.join(work, `answers-${counter++}.json`);
  writeFileSync(file, JSON.stringify(answers));
  return file;
}

/** A folder as create-launchway leaves it before the preset: package.json and pnpm-workspace.yaml. */
function newFolder(): Tree {
  const tree = createTree();
  tree.write(
    "package.json",
    JSON.stringify({ name: "acme-platform", private: true, devDependencies: { nx: "24.1.1" } }),
  );
  tree.write("pnpm-workspace.yaml", "packages: []\n");
  return tree;
}

async function run(answers: LaunchwayAnswers, tree = newFolder()): Promise<Tree> {
  await presetGenerator(tree, { answers: answersFile(answers) });
  return tree;
}

function read(tree: Tree, file: string): string {
  const text = tree.read(file, "utf-8");
  if (text === null) throw new Error(`${file} was not written`);
  return text;
}

/** Every file in the tree, sorted. */
function allFiles(tree: Tree, folder = ""): string[] {
  return tree
    .children(folder)
    .flatMap((child) => {
      const file = folder === "" ? child : `${folder}/${child}`;
      return tree.isFile(file) ? [file] : allFiles(tree, file);
    })
    .sort();
}

/**
 * Fails when a written file names a path of Launchway's own repository: `packages/…` (Launchway's
 * sources; a new repository has them in `node_modules/@launchway/…`) or `dev/…` (its development
 * tooling). docs/launchway/ is Launchway's documentation, copied to be read as it is: it
 * describes Launchway's repository, and says so at the top.
 */
function expectNoLaunchwayPaths(tree: Tree) {
  for (const file of allFiles(tree).filter((f) => !f.startsWith("docs/launchway/"))) {
    const text = read(tree, file);
    expect(text, file).not.toMatch(/(^|[\s`"'(/.])packages\/(?!\*)/m);
    expect(text, file).not.toMatch(/(^|[^\w.@/-])dev\//m);
  }
}

/** Evaluates a rendered environments.ts under Node (types are stripped) and returns its exports. */
async function evaluate(source: string): Promise<Record<string, unknown>> {
  const file = path.join(work, `environments-${counter++}.ts`);
  writeFileSync(file, source);
  return (await import(file)) as Record<string, unknown>;
}

describe("the preset, with two environments", async () => {
  const tree = await run(TWO);
  const files = allFiles(tree);

  it("writes the whole repository, and nothing of Launchway's own sources or example", () => {
    expect(files).toEqual(
      expect.arrayContaining([
        ".claude/settings.json",
        ".claude/skills/well-architected/SKILL.md",
        ".editorconfig",
        ".github/CODEOWNERS",
        ".github/workflows/deploy.yml",
        ".github/workflows/pr-checks.yml",
        ".gitignore",
        ".gitleaks.toml",
        ".mcp.json",
        ".node-version",
        ".python-version",
        "AGENTS.md",
        "CLAUDE.md",
        "README.md",
        "biome.json",
        "docs/decisions/0001-record-architecture-decisions.md",
        "docs/decisions/README.md",
        "docs/launchway/README.md",
        "docs/launchway/accounts.md",
        "docs/launchway/decisions/0005-packages.md",
        "docs/launchway/decisions/README.md",
        "docs/launchway/design.md",
        "docs/launchway/pipelines.md",
        "domains/.gitkeep",
        "lefthook.yml",
        "libs/py/common/pyproject.toml",
        "libs/py/common/src/launchway_common/__init__.py",
        "libs/py/common/tests/test_naming.py",
        "libs/py/flags/project.json",
        "libs/py/flags/pyproject.toml",
        "libs/py/flags/src/launchway_flags/__init__.py",
        "libs/py/flags/src/launchway_flags/reader.py",
        "libs/py/flags/tests/test_reader.py",
        "libs/ts/.gitkeep",
        "nx.json",
        "package.json",
        "platform/accounts/README.md",
        "platform/accounts/accounts.test.ts",
        "platform/accounts/main.ts",
        "platform/config/environments.test.ts",
        "platform/config/environments.ts",
        "platform/config/index.ts",
        "platform/pipelines/main.ts",
        "platform/pipelines/scripts/install-toolchain.sh",
        "platform/pipelines/units.test.ts",
        "pnpm-workspace.yaml",
        "pyproject.toml",
        "renovate.json",
        "sites/.gitkeep",
        "tools/.gitkeep",
        "tsconfig.base.json",
        "tsconfig.json",
      ]),
    );
    for (const file of files) {
      expect(file).not.toMatch(/^(packages|dev|domains\/orders)\//);
      expect(file).not.toMatch(/(^|\/)docs\/design\.md$/);
    }
  });

  it("carries no account ID but the answers' and placeholders, and no real email address", () => {
    expectNoRealValues(tree);
  });

  it("refers to Launchway's sources only through the installed packages", () => {
    expectNoLaunchwayPaths(tree);
  });

  it("renders environments.ts that evaluates to exactly the config of the answers", async () => {
    const source = read(tree, "platform/config/environments.ts");
    const values = await evaluate(source);
    const config = configFromAnswers(TWO);
    expect(values.devops).toEqual(config.devops);
    expect(values.environments).toEqual(config.environments);
    expect(values.pipelines).toEqual(config.pipelines);
    expect(source).toContain('const prodEmail = "aws-prod@example.net";');
    // prod has no account yet: a placeholder, said so next to it.
    expect(source).toMatch(/A placeholder: [^\n]*\n[^\n]*\n {4}account: "333333333333",/);
    expect(source).not.toMatch(/accountSetupVersion: \d/);
  });

  it("pins the address plan and the accounts in environments.test.ts", () => {
    const test = read(tree, "platform/config/environments.test.ts");
    expect(test).toContain('["staging", "10.10.0.0/16"],\n      ["prod", "10.20.0.0/16"],');
    expect(test).toContain('expect(devops.account).toBe("123456789012");');
    expect(test).toContain('["staging", "234567890123"],\n      ["prod", "333333333333"],');
    expect(test).toContain("toEqual([false, true]);");
    // prod is a placeholder, and staging needs no approval: only staging is deployable.
    expect(test).toContain(
      'expect(deployableEnvironments(environments).map((e) => e.name)).toEqual(["staging"]);',
    );
  });

  it("names the platform owners in CODEOWNERS, with the domains rule before the IAM rules", () => {
    const codeowners = read(tree, ".github/CODEOWNERS");
    expect(codeowners).toMatch(/^\/platform\/ +@acme\/platform @jane$/m);
    expect(codeowners).toMatch(/^\*iam\* +@acme\/platform @jane$/m);
    expect(codeowners).not.toContain("{{owners}}");
  });

  it("pins every Launchway package to the preset's version and keeps pnpm's supply-chain rules", () => {
    const yaml = read(tree, "pnpm-workspace.yaml");
    expect(yaml).toContain(`  "@launchway/nx": ${presetVersion()}\n`);
    expect(yaml).toContain(`  "@launchway/cdk-patterns": ${presetVersion()}\n`);
    expect(yaml).not.toContain("workspace:");
    expect(yaml).toMatch(
      /^minimumReleaseAgeExclude:\n {2}- "@launchway\/\*"\n {2}- create-launchway$/m,
    );
  });

  it("starts decision records from 0001, dated today, and links Launchway's own", () => {
    const first = read(tree, "docs/decisions/0001-record-architecture-decisions.md");
    expect(first).toMatch(/^- Date: \d{4}-\d{2}-\d{2}$/m);
    expect(first).not.toContain("{{date}}");
    expect(read(tree, "docs/decisions/README.md")).toContain("../launchway/decisions/README.md");
    expect(read(tree, "docs/launchway/decisions/README.md")).toContain(
      "| [0005](0005-packages.md) |",
    );
  });

  it("runs the knowledge MCP server from the compiled package, with node", () => {
    expect(JSON.parse(read(tree, ".mcp.json"))).toEqual({
      mcpServers: {
        launchway: {
          type: "stdio",
          command: "node",
          args: ["node_modules/@launchway/knowledge/dist/bin/launchway-mcp.js"],
        },
      },
    });
  });

  it("gives the first steps in the README, pointing to NEXT-STEPS.md for the details", () => {
    const readme = flat(read(tree, "README.md"));
    const order = [
      "[`NEXT-STEPS.md`](NEXT-STEPS.md)",
      "`pnpm github:setup` creates `acme/acme-platform`",
      "Fill in the account IDs",
      "pnpm account:bootstrap <account>",
      "accountSetupVersion: 1",
      "Merge to `main`",
    ].map((text) => readme.indexOf(text));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(readme).toContain("(prod)");
    expect(readme).toContain(
      "Without it CODEOWNERS is only advisory, and any push to main starts the pipelines.",
    );
  });

  it("writes NEXT-STEPS.md: every step to the first deploy, in order, for these answers", () => {
    const raw = read(tree, "NEXT-STEPS.md");
    const steps = flat(raw);
    const order = [
      "## 1. Run the checks",
      "## 2. Put it on GitHub and protect `main`",
      "pnpm github:setup",
      "gh repo create acme/acme-platform --private --source . --push",
      "gh api repos/acme/acme-platform/actions/oidc/customization/sub",
      "gh api repos/acme/acme-platform --jq '{owner: .owner.id, repo: .id}'",
      "gh api --method POST repos/acme/acme-platform/rulesets --input - <<'EOF'",
      "## 3. Check the accounts and emails",
      "| devops | `123456789012` | eu-west-1 | aws-devops@example.net |",
      "| prod | `333333333333` (placeholder) |",
      "placeholders (prod)",
      "## 4. Set up the AWS accounts",
      "aws sso login",
      "pnpm account:bootstrap devops pnpm account:deploy devops",
      "install the AWS Connector for GitHub app on `acme`",
      "### Then each environment, in order: staging, prod",
      "pnpm account:bootstrap staging pnpm account:deploy staging pnpm account:bootstrap prod",
      "accountSetupVersion: 1",
      "that needs an approval (prod)",
      "## 5. Add a domain and a project",
      "## When you're done",
    ].map((text) => [text, steps.indexOf(text)] as const);
    expect(order.filter(([, index]) => index < 0)).toEqual([]);
    const indexes = order.map(([, index]) => index);
    expect([...indexes].sort((a, b) => a - b)).toEqual(indexes);
    expect(flat(raw)).toContain("delete this file in a pull request");
    expect(raw.split("\n").filter((line) => line.length > 100)).toEqual([]);
  });

  it("gives the ruleset command in NEXT-STEPS.md, ready to paste", () => {
    const steps = read(tree, "NEXT-STEPS.md");
    expect(flat(steps)).toContain(
      "Without it CODEOWNERS is only advisory, and any push to main starts the pipelines.",
    );
    const block = /\n```bash\n(gh api --method POST [\s\S]*?)\n```\n/.exec(steps)?.[1];
    const lines = (block ?? "").split("\n");
    expect(lines[0]).toBe(
      "gh api --method POST repos/acme/acme-platform/rulesets --input - <<'EOF'",
    );
    expect(lines.at(-1)).toBe("EOF");
    expect(JSON.parse(lines.slice(1, -1).join("\n")).rules[2].parameters).toMatchObject({
      require_code_owner_review: true,
    });
  });

  it("asks before an agent runs pnpm github:setup in any form, or gh commands that change GitHub", () => {
    const settings = JSON.parse(read(tree, ".claude/settings.json")) as {
      permissions: { allow?: string[]; ask: string[]; deny: string[] };
    };
    /** A Bash rule as Claude Code reads it: `*` matches anything, line breaks included. */
    const matches = (rule: string, command: string) => {
      const pattern = /^Bash\((.*)\)$/.exec(rule)?.[1];
      if (pattern === undefined) return false;
      const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*");
      return new RegExp(`^${escaped}$`, "s").test(command);
    };
    const asked = (command: string) =>
      settings.permissions.ask.some((rule) => matches(rule, command));
    for (const command of [
      "pnpm github:setup",
      "pnpm github:setup --dry-run",
      "pnpm github:setup --yes",
      'pnpm github:setup "-y"',
      "pnpm github:setup\t-y",
      "pnpm  github:setup  --yes",
      "pnpm run github:setup -- --yes",
      "pnpm exec launchway github setup --yes",
      "pnpm exec launchway\tgithub\tsetup -y",
      "node node_modules/@launchway/nx/dist/bin/launchway.js github setup --yes",
      "node node_modules/@launchway/nx/dist/github/main.js setup -y",
      "script -q /dev/null pnpm github:setup --yes",
      "gh repo create acme/acme-platform --private --source . --push",
      "gh api --method POST repos/acme/acme-platform/rulesets --input -",
      "gh api -X PUT repos/acme/acme-platform/rulesets/7 --input -",
      "gh api repos/acme/acme-platform/rulesets/7 -XDELETE",
    ]) {
      expect(asked(command), command).toBe(true);
    }
    // Reading stays unasked.
    for (const command of ["gh api repos/acme/acme-platform/rulesets", "pnpm check"]) {
      expect(asked(command), command).toBe(false);
    }
    // Nothing allows them outright, and they are asked, not denied: a person may say yes.
    expect(
      (settings.permissions.allow ?? []).some((rule) => /github|gh (repo|api)/.test(rule)),
    ).toBe(false);
    expect(settings.permissions.deny.some((rule) => rule.includes("github"))).toBe(false);
  });

  it("adds pnpm github:setup to the root scripts", () => {
    expect(JSON.parse(read(tree, "package.json")).scripts["github:setup"]).toBe(
      "launchway github setup",
    );
  });

  it("refuses a second run on the same folder, without changing a file", async () => {
    const before = read(tree, "AGENTS.md");
    await expect(presetGenerator(tree, { answers: answersFile(TWO) })).rejects.toThrow(
      /already holds a repository \(\.claude\/settings\.json, [\s\S]*, and \d+ more\)[\s\S]*pnpm launchway update/,
    );
    expect(read(tree, "AGENTS.md")).toBe(before);
  });
});

describe("the preset, with four environments and every account ID", async () => {
  const tree = await run(FOUR);

  it("numbers the address ranges and makes the last environment production, with an approval", async () => {
    const values = await evaluate(read(tree, "platform/config/environments.ts"));
    expect(values.environments).toEqual(configFromAnswers(FOUR).environments);
    expect(values.devops).toEqual(configFromAnswers(FOUR).devops);
    const source = read(tree, "platform/config/environments.ts");
    expect(source).not.toContain("A placeholder");
    expect(source).toContain(
      "// This repository's OIDC tokens use GitHub's immutable subject, with these IDs.",
    );
    expect(source.match(/approvalBefore: true/g)).toHaveLength(1);
  });

  it("pins the four ranges and accounts in the test", () => {
    const test = read(tree, "platform/config/environments.test.ts");
    expect(test).toContain(
      '["dev", "10.10.0.0/16"],\n      ["qa", "10.20.0.0/16"],\n      ["staging", "10.30.0.0/16"],\n      ["prod", "10.40.0.0/16"],',
    );
    expect(test).toContain('["prod", "200000000003"],');
    expect(test).toContain("toEqual([false, false, false, false]);");
    // prod needs an approval, and its accountSetupVersion is not set yet.
    expect(test).toContain('.toEqual(["dev", "qa", "staging"]);');
  });

  it("lists the environments in order in the README", () => {
    expect(read(tree, "README.md")).toContain("`dev` → `qa` → `staging` → `prod`");
    expect(read(tree, "README.md")).not.toContain("Fill in the account IDs");
  });

  it("says in NEXT-STEPS.md that the IDs are already there, and marks no placeholder", () => {
    const steps = flat(read(tree, "NEXT-STEPS.md"));
    expect(steps).toContain("wrote its IDs (owner 1001, repository 2002)");
    expect(steps).not.toContain("actions/oidc/customization/sub");
    expect(steps).not.toContain("(placeholder)");
    expect(steps).toContain("### Then each environment, in order: dev, qa, staging, prod");
  });
});

describe("the preset, with production and chosen approvals", async () => {
  /** dev → qa → staging → sandbox → prod, with an approval before staging too. */
  const CHOSEN: LaunchwayAnswers = {
    ...FOUR,
    name: "chosen-approvals",
    environments: ["dev", "qa", "staging", "sandbox", "prod"].map((name, i) => ({
      name,
      account: `20000000000${i}`,
      alertEmail: `aws-${name}@example.net`,
      ...(name === "staging" ? { approvalBefore: true } : {}),
    })),
  };
  const tree = await run(CHOSEN);

  it("renders production, and evaluates to exactly the config of the answers", async () => {
    const values = await evaluate(read(tree, "platform/config/environments.ts"));
    const config = configFromAnswers(CHOSEN);
    expect(values.environments).toEqual(config.environments);
    const environments = values.environments as EnvironmentConfig[];
    expect(
      environments.map((e) => [
        e.name,
        isProduction(e, environments),
        needsApproval(e, environments),
      ]),
    ).toEqual([
      ["dev", false, false],
      ["qa", false, false],
      ["staging", false, true],
      ["sandbox", false, false],
      ["prod", true, true],
    ]);
    const source = read(tree, "platform/config/environments.ts");
    expect(source.match(/production: true/g)).toHaveLength(1);
    expect(source.match(/approvalBefore: true/g)).toHaveLength(2);
    // Production keeps its approval even if production: true were removed.
    const prod = environments.find((e) => e.name === "prod");
    expect(prod?.approvalBefore).toBe(true);
    const withoutProduction = environments.map(({ production: _, ...e }) => e);
    expect(needsApproval(prod as EnvironmentConfig, withoutProduction)).toBe(true);
  });

  it("pins production and the approvals in environments.test.ts", () => {
    const test = read(tree, "platform/config/environments.test.ts");
    expect(test).toContain(
      '["dev", false, false],\n      ["qa", false, false],\n      ["staging", false, true],\n      ["sandbox", false, false],\n      ["prod", true, true],',
    );
  });
});

describe("the preset's answers", () => {
  it("are all checked, and every problem is listed at once", async () => {
    const bad = {
      ...TWO,
      name: "Bad Name",
      codeowners: ["not-a-handle"],
      environments: [
        { name: "dev", alertEmail: "a@example.net" },
        { name: "qa", alertEmail: "a@example.net" },
        { name: "prod", alertEmail: "a@example.net", budgetUsd: -1 },
      ],
    };
    const error = await presetGenerator(newFolder(), { answers: answersFile(bad) }).then(
      () => undefined,
      (e: Error) => e,
    );
    expect(error?.message).toMatch(/The answers have \d+ problem\(s\):/);
    expect(error?.message).toContain('The name "Bad Name"');
    expect(error?.message).toContain('The code owner "not-a-handle"');
    expect(error?.message).toContain("The budget of prod");
    expect(error?.message).toContain('Environment "prod": give its 12-digit account ID');
  });

  it("must be a readable JSON file", async () => {
    await expect(
      presetGenerator(newFolder(), { answers: path.join(work, "missing.json") }),
    ).rejects.toThrow(/Could not read the answers file/);
    await expect(presetGenerator(newFolder(), { answers: "" })).rejects.toThrow(/--answers=/);
  });

  it("are refused before anything is written", async () => {
    const tree = newFolder();
    await expect(
      presetGenerator(tree, { answers: answersFile({ ...TWO, environments: [] }) }),
    ).rejects.toThrow(/at least one environment/);
    expect(allFiles(tree).filter((f) => f !== ".prettierrc")).toEqual([
      "package.json",
      "pnpm-workspace.yaml",
    ]);
  });
});

describe("the preset in a folder with pnpm overrides", () => {
  it("keeps them, so tarballs or a local registry stay in use", async () => {
    const tree = newFolder();
    tree.write(
      "pnpm-workspace.yaml",
      'packages: []\noverrides:\n  "@launchway/nx": "file:/tmp/launchway-nx-0.0.0.tgz"\n',
    );
    await presetGenerator(tree, { answers: answersFile(TWO) });
    expect(read(tree, "pnpm-workspace.yaml")).toMatch(
      /\n\noverrides:\n {2}"@launchway\/nx": "file:\/tmp\/launchway-nx-0\.0\.0\.tgz"\n$/,
    );
  });

  it("writes none when the folder has none", async () => {
    const tree = await run(TWO);
    expect(read(tree, "pnpm-workspace.yaml")).not.toMatch(/^overrides:/m);
  });
});

describe("the preset with the orders example", async () => {
  const tree = await run({ ...TWO, example: true });

  it("adds the example with the generators: the domain, OrderCreated and both projects", () => {
    for (const file of [
      "domains/orders/AGENTS.md",
      "domains/orders/infra/flags.json",
      "domains/orders/libs/contracts/events/order-created.schema.json",
      "domains/orders/projects/orders-api/app/openapi.yaml",
      "domains/orders/projects/orders-api/infra/src/stack.ts",
      "domains/orders/projects/invoice-worker/app/pyproject.toml",
      "domains/orders/projects/invoice-worker/infra/src/stack.ts",
    ]) {
      expect(tree.exists(file), file).toBe(true);
    }
    const schema = JSON.parse(
      read(tree, "domains/orders/libs/contracts/events/order-created.schema.json"),
    ) as Record<string, unknown>;
    expect(schema["x-launchway-source"]).toBe("orders.orders-api");
    expect(read(tree, ".github/CODEOWNERS")).toMatch(
      /^\/domains\/orders\/ +@acme\/platform @jane$/m,
    );
    expect(read(tree, "pyproject.toml")).toContain(
      '  "domains/orders/projects/invoice-worker/app",',
    );
  });

  it("writes no path of Launchway's own repository, in the example's files either", () => {
    expectNoLaunchwayPaths(tree);
  });

  it("carries no real account ID or email address, in the example's files either", () => {
    expectNoRealValues(tree);
  });

  it("references Launchway's packages from node_modules, not packages/", () => {
    const infra = JSON.parse(read(tree, "domains/orders/projects/orders-api/infra/tsconfig.json"));
    expect(infra.references).toEqual([{ path: "../../../../../platform/config" }]);
    const app = JSON.parse(read(tree, "domains/orders/projects/orders-api/app/tsconfig.json"));
    expect(app.references).toBeUndefined();
    const domain = JSON.parse(read(tree, "domains/orders/infra/tsconfig.json"));
    expect(domain.references).toEqual([{ path: "../../../platform/config" }]);
    expect(JSON.parse(read(tree, "domains/orders/infra/flags.json")).$schema).toBe(
      "../../../node_modules/@launchway/cdk-patterns/schemas/flags.schema.json",
    );
  });
});
