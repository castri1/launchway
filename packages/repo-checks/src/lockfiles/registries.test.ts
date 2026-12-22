import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkNpmrc,
  checkRegistrySettings,
  checkWorkspaceRegistries,
  parseWorkspaceYaml,
  shown,
} from "./registries.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function repository(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), "repo-checks-registries-"));
  dirs.push(root);
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  return root;
}

/** An environment variable placeholder, as .npmrc files write them: `${NAME}`. */
const placeholder = (name: string) => ["$", "{", name, "}"].join("");
const ASK = "Remove it, or ask the platform owners.";
const ALLOWED =
  "(.npmrc may set only registry, @<scope>:registry, credentials for registry.npmjs.org, strict-ssl, save-exact, auto-install-peers)";

const notNpm = (file: string, setting: string, url: string) =>
  `${file}: ${setting} points to ${url}, not the npm registry (https://registry.npmjs.org/). pnpm downloads every package that pnpm-lock.yaml lists without a tarball URL from it, and the lockfile doesn't show that: remove the setting (without one, pnpm uses the npm registry).`;

/** The registry problems of a pnpm-workspace.yaml's text. */
const workspaceRegistries = (text: string) =>
  checkWorkspaceRegistries(parseWorkspaceYaml(text).data);

describe("shown", () => {
  it("never shows credentials, a query or a fragment", () => {
    expect(shown("https://user:s3cret@npm.example.net/path/?token=x#y")).toBe(
      "https://npm.example.net/path/",
    );
    expect(shown(placeholder("NPM_REGISTRY"))).toBe("a value that is not a URL");
    expect(shown(3)).toBe("a value that is not a URL");
  });
});

describe("checkNpmrc", () => {
  it("accepts the npm registry, its credentials and the allowed settings", () => {
    expect(
      checkNpmrc(
        [
          "# comment",
          "; another comment",
          "registry=https://registry.npmjs.org/",
          "@acme:registry = https://registry.npmjs.org",
          "//registry.npmjs.org/:_authToken=npm_not-a-real-token",
          "strict-ssl=true",
          "save-exact",
          "auto-install-peers=false",
          "",
        ].join("\n"),
        ".npmrc",
      ),
    ).toEqual([]);
  });

  it("reports another registry, a scoped one and ini sections", () => {
    expect(
      checkNpmrc(
        [
          'registry="https://user:pw@npm.evil.example.net/"',
          "@acme:registry=https://npm.evil.example.net/acme/",
          "[profile]",
        ].join("\n"),
        "sites/web/.npmrc",
      ),
    ).toEqual([
      notNpm("sites/web/.npmrc", "registry", "https://npm.evil.example.net/"),
      notNpm("sites/web/.npmrc", "@acme:registry", "https://npm.evil.example.net/acme/"),
      `sites/web/.npmrc: has an ini section, which this check can't read. ${ASK}`,
    ]);
  });

  it("fails closed on every other setting, naming the ones that redirect pnpm's configuration", () => {
    expect(
      checkNpmrc(
        [
          "pnpmfile=.hooks.cjs",
          "global-pnpmfile=/tmp/hooks.cjs",
          "config-dependencies=evil-config",
          "userconfig=./other.npmrc",
          "globalconfig=./global.npmrc",
          "include=./more.npmrc",
          "fetch-registry=https://npm.evil.example.net/",
          "node-linker=hoisted",
          "strict-ssl=false",
          "save-exact=maybe",
        ].join("\n"),
        ".npmrc",
      ),
    ).toEqual([
      `.npmrc: pnpmfile loads hooks that can change the registries, which this check can't follow ${ALLOWED}. ${ASK}`,
      `.npmrc: global-pnpmfile loads hooks that can change the registries, which this check can't follow ${ALLOWED}. ${ASK}`,
      `.npmrc: config-dependencies installs config dependencies, whose hooks can change the registries, which this check can't follow ${ALLOWED}. ${ASK}`,
      `.npmrc: userconfig reads settings from another file, which this check can't follow ${ALLOWED}. ${ASK}`,
      `.npmrc: globalconfig reads settings from another file, which this check can't follow ${ALLOWED}. ${ASK}`,
      `.npmrc: include delegates settings to other files, which this check can't follow ${ALLOWED}. ${ASK}`,
      `.npmrc: fetch-registry is not a setting this check allows ${ALLOWED}. ${ASK}`,
      `.npmrc: node-linker is not a setting this check allows ${ALLOWED}. ${ASK}`,
      `.npmrc: strict-ssl may only be strict-ssl=true: with false, any server could answer for the registry. ${ASK}`,
      `.npmrc: save-exact may only be save-exact=true or save-exact=false. ${ASK}`,
    ]);
  });

  it("fails on environment variable placeholders, and never prints a credential's value", () => {
    const problems = checkNpmrc(
      [
        `registry=${placeholder("MIRROR")}`,
        `${placeholder("KEY")}=1`,
        `//registry.npmjs.org/:_authToken=${placeholder("NPM_TOKEN")}`,
        "//npm.evil.example.net/:_authToken=s3cret-token",
      ].join("\n"),
      ".npmrc",
    );
    expect(problems).toEqual([
      ".npmrc: registry uses an environment variable placeholder, so what pnpm reads depends on an environment this check can't see. Write the value out, or remove the setting.",
      `.npmrc: ${placeholder("KEY")} uses an environment variable placeholder, so what pnpm reads depends on an environment this check can't see. Write the value out, or remove the setting.`,
      ".npmrc: //registry.npmjs.org/:_authToken uses an environment variable placeholder, so what pnpm reads depends on an environment this check can't see. Keep credentials in your own ~/.npmrc or in CI's environment, not in the repository.",
      `.npmrc: //npm.evil.example.net/:_authToken sets credentials or TLS for another registry (npm.evil.example.net), which only matters if pnpm installs from it. ${ASK}`,
    ]);
    expect(problems.join("\n")).not.toContain("s3cret-token");
    expect(problems.join("\n")).not.toContain("NPM_TOKEN");
  });
});

describe("parseWorkspaceYaml", () => {
  it("reads plain YAML", () => {
    expect(parseWorkspaceYaml("packages:\n  - platform/*\n")).toEqual({
      data: { packages: ["platform/*"] },
      problems: [],
    });
  });

  it("refuses anchors, aliases and merge keys, so it reads exactly what pnpm reads", () => {
    const { problems } = parseWorkspaceYaml(
      [
        "base: &npm https://registry.npmjs.org/",
        "registry: *npm",
        "registries:",
        "  <<: { default: https://npm.evil.example.net/ }",
      ].join("\n"),
    );
    expect(problems).toEqual([
      "pnpm-workspace.yaml: uses YAML anchors (&npm), aliases (*npm), merge keys (<<), which this check refuses so that it reads exactly what pnpm reads. Write every value out in full.",
    ]);
  });

  it("fails on duplicate keys and invalid YAML", () => {
    expect(
      parseWorkspaceYaml(
        "registry: https://registry.npmjs.org/\nregistry: https://npm.evil.example.net/\n",
      ).problems,
    ).toEqual([
      "pnpm-workspace.yaml: is not valid YAML (Map keys must be unique at line 2, column 1). Fix it, so that pnpm and this check read the same settings.",
    ]);
    expect(parseWorkspaceYaml("packages: [\n").problems[0]).toMatch(
      /^pnpm-workspace\.yaml: is not valid YAML \(.+\)\. Fix it, so that pnpm and this check read the same settings\.$/,
    );
  });
});

describe("checkWorkspaceRegistries", () => {
  it("accepts no registry setting, or the npm registry in each shape", () => {
    expect(workspaceRegistries("packages: []\ncatalog:\n  a: 1.0.0\n")).toEqual([]);
    expect(
      workspaceRegistries(
        [
          "registry: https://registry.npmjs.org/",
          "registrySupportsTimeField: true",
          "registries:",
          "  https://registry.npmjs.org/:",
          '    scopes: ["@acme"]',
        ].join("\n"),
      ),
    ).toEqual([]);
    expect(workspaceRegistries("registries:\n  default: https://registry.npmjs.org/\n")).toEqual(
      [],
    );
  });

  it("reports every setting that points pnpm at another registry", () => {
    expect(
      workspaceRegistries(
        [
          "registry: https://npm.evil.example.net/",
          "registries:",
          "  https://npm.corp.example.net/:",
          '    scopes: ["@"]',
          "  '@acme': https://npm.evil.example.net/acme/",
          "  weird: 3",
          "namedRegistries:",
          "  work: https://npm.corp.example.net/",
          "registryMirror: https://npm.evil.example.net/",
        ].join("\n"),
      ),
    ).toEqual([
      notNpm("pnpm-workspace.yaml", "registry", "https://npm.evil.example.net/"),
      notNpm("pnpm-workspace.yaml", "registries", "https://npm.corp.example.net/"),
      notNpm("pnpm-workspace.yaml", "registries.@acme", "https://npm.evil.example.net/acme/"),
      `pnpm-workspace.yaml: registries.weird has a shape this check can't read. ${ASK}`,
      notNpm("pnpm-workspace.yaml", "namedRegistries.work", "https://npm.corp.example.net/"),
      `pnpm-workspace.yaml: registryMirror is a registry setting this check doesn't know. ${ASK}`,
    ]);
  });

  it("fails on any setting that redirects pnpm's configuration, even empty", () => {
    expect(
      workspaceRegistries(
        [
          "include:",
          "  - ./more-settings.yaml",
          "configDependencies: {}",
          "pnpmfile: ./hooks.cjs",
          "globalPnpmfile: ./global-hooks.cjs",
          "updateConfig: {}",
          "pnprServer: https://pnpr.example.net/",
          "userconfig: ./other.npmrc",
          "globalconfig: ./global.npmrc",
        ].join("\n"),
      ),
    ).toEqual([
      `pnpm-workspace.yaml: include delegates settings to other files, which this check can't follow. ${ASK}`,
      `pnpm-workspace.yaml: configDependencies installs config dependencies, whose hooks can change the registries, which this check can't follow. ${ASK}`,
      `pnpm-workspace.yaml: pnpmfile names a pnpmfile, whose hooks can change the registries, which this check can't follow. ${ASK}`,
      `pnpm-workspace.yaml: globalPnpmfile names a pnpmfile, whose hooks can change the registries, which this check can't follow. ${ASK}`,
      `pnpm-workspace.yaml: updateConfig changes pnpm's settings, the registries included, which this check can't follow. ${ASK}`,
      `pnpm-workspace.yaml: pnprServer delegates installs to a pnpr server, which this check can't follow. ${ASK}`,
      `pnpm-workspace.yaml: userconfig reads settings from another file, which this check can't follow. ${ASK}`,
      `pnpm-workspace.yaml: globalconfig reads settings from another file, which this check can't follow. ${ASK}`,
    ]);
  });
});

describe("checkRegistrySettings", () => {
  it("reads the .npmrc of the root and of every project, and the root's pnpmfiles", () => {
    const root = repository({
      ".npmrc": "registry=https://npm.evil.example.net/\n",
      "platform/config/.npmrc": "@acme:registry=https://npm.evil.example.net/\n",
      "platform/other/.npmrc": "registry=https://registry.npmjs.org/\n",
      "not-a-project/.npmrc": "registry=https://npm.evil.example.net/\n",
      ".pnpmfile.cjs": "module.exports = {};\n",
    });
    const workspace = parseWorkspaceYaml("registry: https://npm.evil.example.net/\n").data;
    expect(checkRegistrySettings(root, workspace, ["platform/config", "platform/other"])).toEqual([
      notNpm("pnpm-workspace.yaml", "registry", "https://npm.evil.example.net/"),
      `.pnpmfile.cjs: pnpm loads it as hooks, which can change the registries, and this check can't follow them. ${ASK}`,
      notNpm(".npmrc", "registry", "https://npm.evil.example.net/"),
      notNpm("platform/config/.npmrc", "@acme:registry", "https://npm.evil.example.net/"),
    ]);
  });
});
