/**
 * Module boundary rules (docs/design.md section 3, "Dependency rules").
 *
 * Every Nx project carries one scope tag and one type tag:
 *   scope: scope:launchway (packages/), scope:global (libs/), scope:platform (platform/, sites/,
 *          tools/), domain:<name> (domains/<name>/)
 *   type:  type:lib, type:project, type:contracts, type:tool
 * and the tags must match the project's folder (see `expectedTags`).
 *
 * `packages/` holds Launchway itself, published to npm: it may depend only on other Launchway
 * packages, never on a repository's own code or values, which it is given instead. Outside it,
 * Launchway's tools are run as bins, never depended on, and only platform uses the account setup
 * and the pipelines (`launchwayPackageBreach`). In this repository the packages are Nx projects;
 * in a repository created with Launchway they are npm packages (Nx external nodes, `npm:…`), and
 * the same rules apply to dependencies on them.
 *
 * The rules work on the Nx project graph, so they cover TypeScript and Python alike.
 */

export const TYPES = ["lib", "project", "contracts", "tool"] as const;
export type ProjectType = (typeof TYPES)[number];

export type Scope =
  | { kind: "launchway" }
  | { kind: "global" }
  | { kind: "platform" }
  | { kind: "domain"; domain: string };

export interface GraphProject {
  name: string;
  root: string;
  tags: string[];
  /** The file that sets the project's tags: `package.json` or `project.json`, if known. */
  configFile?: "package.json" | "project.json";
}

export interface GraphDependency {
  source: string;
  /** A project's name, or an Nx external node (such as `npm:@launchway/pipelines`). */
  target: string;
  /** Set when the target is an installed npm package (an Nx external node): its package name. */
  targetPackage?: string;
  /** Set when the edge comes from a Python import that the source's pyproject.toml does not declare. */
  undeclaredImport?: UndeclaredImport;
}

export interface UndeclaredImport {
  /** The imported top-level module, such as `launchway_common`. */
  module: string;
  /** Repository-relative file and 1-based line of the first such import. */
  file: string;
  line: number;
  /** The distribution name to declare, such as `launchway-common`. */
  distribution: string;
}

export interface BoundaryGraph {
  projects: GraphProject[];
  dependencies: GraphDependency[];
}

interface TaggedProject extends GraphProject {
  scope: Scope;
  type: ProjectType;
}

const DOMAIN_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const TAG_HELP =
  "every project needs exactly one scope tag (scope:launchway, scope:global, scope:platform or domain:<name>) " +
  "and exactly one type tag (type:lib, type:project, type:contracts or type:tool)";

type ParsedTags = { ok: true; scope: Scope; type: ProjectType } | { ok: false; problem: string };

/** Reads the scope and type tags. Tags with other prefixes (such as Nx's `npm:private`) are ignored. */
export function parseTags(tags: string[]): ParsedTags {
  const scopes: Scope[] = [];
  const types: ProjectType[] = [];
  const unknown: string[] = [];
  for (const tag of tags) {
    if (tag === "scope:launchway") scopes.push({ kind: "launchway" });
    else if (tag === "scope:global") scopes.push({ kind: "global" });
    else if (tag === "scope:platform") scopes.push({ kind: "platform" });
    else if (tag.startsWith("domain:")) {
      const domain = tag.slice("domain:".length);
      if (DOMAIN_NAME.test(domain)) scopes.push({ kind: "domain", domain });
      else unknown.push(tag);
    } else if (tag.startsWith("scope:")) unknown.push(tag);
    else if (tag.startsWith("type:")) {
      const type = tag.slice("type:".length);
      if ((TYPES as readonly string[]).includes(type)) types.push(type as ProjectType);
      else unknown.push(tag);
    }
  }
  if (unknown.length > 0) {
    return { ok: false, problem: `has unknown tag(s) ${unknown.join(", ")}` };
  }
  const [scope] = scopes;
  const [type] = types;
  if (scopes.length !== 1 || scope === undefined) {
    return { ok: false, problem: `has ${scopes.length} scope tags` };
  }
  if (types.length !== 1 || type === undefined) {
    return { ok: false, problem: `has ${types.length} type tags` };
  }
  return { ok: true, scope, type };
}

/** The tags a project's folder requires: one scope, and one of `types`. */
export interface ExpectedTags {
  scope: string;
  types: ProjectType[];
}

/**
 * The tags a folder requires, so that a project cannot opt out of the rules by its tags.
 * Returns undefined for a folder outside the layout, where no project may live.
 */
export function expectedTags(root: string): ExpectedTags | undefined {
  const parts = root.split("/");
  const [top, second, third, fourth] = parts;
  if (top === "domains" && second) {
    const scope = `domain:${second}`;
    if (third === "libs" && fourth === "contracts") return { scope, types: ["contracts"] };
    if (third === "libs" && fourth) return { scope, types: ["lib"] };
    if ((third === "projects" && fourth) || third === "infra") return { scope, types: ["project"] };
    return undefined;
  }
  if (top === "packages" && second) return { scope: "scope:launchway", types: ["lib", "tool"] };
  if (top === "libs" && second) return { scope: "scope:global", types: ["lib"] };
  if (top === "sites" && second) return { scope: "scope:platform", types: ["project"] };
  if (top === "platform" && second) return { scope: "scope:platform", types: ["lib", "project"] };
  if (top === "tools" && second) return { scope: "scope:platform", types: ["tool"] };
  return undefined;
}

export const PROJECT_FOLDERS =
  "packages/<name>, libs/<ts|py>/<name>, domains/<domain>/libs/<name>, domains/<domain>/libs/contracts, " +
  "domains/<domain>/projects/<project>/<app|infra>, domains/<domain>/infra, platform/<name>, " +
  "sites/<name> and tools/<name>";

/** `domains/<d>/projects/<p>/` if the root is inside a domain project's folder. */
function projectFolder(root: string): string | undefined {
  const [top, domain, projects, project] = root.split("/");
  if (top === "domains" && domain && projects === "projects" && project) {
    return `domains/${domain}/projects/${project}/`;
  }
  return undefined;
}

function tagsLocation(project: GraphProject): string {
  const inPackageJson = `"nx": { "tags": [...] } in ${project.root}/package.json`;
  const inProjectJson = `"tags" in ${project.root}/project.json`;
  if (project.configFile === "package.json") return inPackageJson;
  if (project.configFile === "project.json") return inProjectJson;
  return `${inPackageJson}, or ${inProjectJson}`;
}

function formatExpected(expected: ExpectedTags): string {
  return `${expected.scope}, ${expected.types.map((t) => `type:${t}`).join(" or ")}`;
}

function scopeTag(scope: Scope): string {
  return scope.kind === "domain" ? `domain:${scope.domain}` : `scope:${scope.kind}`;
}

function describe(project: TaggedProject): string {
  return `${project.name} (${scopeTag(project.scope)}, type:${project.type})`;
}

function isGlobalLib(project: TaggedProject): boolean {
  return project.scope.kind === "global" && project.type === "lib";
}

interface Breach {
  rule: string;
  fix: string;
}

/** Launchway's tools: commands, run as bins (the root package.json scripts), never depended on. */
export const LAUNCHWAY_TOOL_PACKAGES = [
  "@launchway/nx",
  "@launchway/knowledge",
  "@launchway/repo-checks",
  "@launchway/release",
  "create-launchway",
] as const;

/** Launchway's account setup and pipelines: used only by platform (platform/accounts, platform/pipelines). */
export const LAUNCHWAY_PLATFORM_PACKAGES = ["@launchway/accounts", "@launchway/pipelines"] as const;

/** Whether an npm package name is one of Launchway's packages. */
export function isLaunchwayPackage(name: string): boolean {
  return name.startsWith("@launchway/") || name === "create-launchway";
}

/**
 * The npm package of a project in packages/: `packages/<name>` is `@launchway/<name>`
 * (decision 0005), and `packages/create-launchway` is `create-launchway`.
 */
export function launchwayPackageOf(root: string): string | undefined {
  const [top, folder] = root.split("/");
  if (top !== "packages" || !folder) return undefined;
  return folder === "create-launchway" ? folder : `@launchway/${folder}`;
}

/**
 * Returns why a project outside packages/ must not depend on the Launchway package `name`, or
 * undefined if it may. The same rule whether the package is a project here or an installed npm
 * package; `type` is its type tag when it is a project.
 */
export function launchwayPackageBreach(
  source: TaggedProject,
  name: string,
  type?: ProjectType,
): Breach | undefined {
  const remove = `remove the dependency on ${name} from ${source.root} (its imports, and the entry in its package.json)`;
  if ((LAUNCHWAY_TOOL_PACKAGES as readonly string[]).includes(name) || type === "tool") {
    return {
      rule: `Launchway's tools (${LAUNCHWAY_TOOL_PACKAGES.join(", ")}) are commands: outside packages/, nothing may depend on them`,
      fix: `${remove}; run the tool's bin instead, from a root package.json script or \`pnpm exec <bin>\` (the root package.json lists the Launchway packages, so their bins are installed)`,
    };
  }
  if (
    (LAUNCHWAY_PLATFORM_PACKAGES as readonly string[]).includes(name) &&
    source.scope.kind !== "platform"
  ) {
    return {
      rule: `${LAUNCHWAY_PLATFORM_PACKAGES.join(" and ")} (the account setup and the pipelines) may be used only by platform projects (scope:platform), such as platform/accounts and platform/pipelines`,
      fix: `${remove}; for the repository's config use @launchway/config (or platform/config), for shared platform helpers @launchway/platform-shared, and for CDK patterns @launchway/cdk-patterns`,
    };
  }
  return undefined;
}

/** Returns why `source` must not depend on `target`, or undefined if the dependency is allowed. */
export function findBreach(source: TaggedProject, target: TaggedProject): Breach | undefined {
  const remove = `remove the import of ${target.name} from ${source.root}`;

  // Launchway (packages/) is published and installed into other repositories, so it can't
  // reach into this one: a repository's code and values are passed to it. Before the tool
  // exception below, which would let Launchway's own tools through.
  if (source.scope.kind === "launchway") {
    if (target.scope.kind === "launchway") return undefined;
    return {
      rule: "Launchway packages (packages/, scope:launchway) may depend only on other Launchway packages, never on a repository's own code or values",
      fix: `${remove}; pass what it needs in as an argument (the config from platform/config is given to launchwayApp(), accountsApp() and pipelinesApp(), and commands load it with loadRepoConfig(findRepoRoot(process.cwd()))), or move the shared code into a package in packages/`,
    };
  }

  // Launchway's libraries are open to all; its tools are run, not depended on; its account setup
  // and pipelines are for platform only. Before the tool exception below: it covers tools too.
  if (target.scope.kind === "launchway") {
    return launchwayPackageBreach(
      source,
      launchwayPackageOf(target.root) ?? target.name,
      target.type,
    );
  }

  // Tools (generators, these checks) may read anything else.
  if (source.type === "tool") return undefined;

  // The parts of one project (its app and its infra) may depend on each other: that is how a
  // change to the app marks the infra as affected.
  const folder = projectFolder(source.root);
  if (folder !== undefined && folder === projectFolder(target.root)) return undefined;

  // Platform: only platform libraries are open to everyone else.
  if (target.scope.kind === "platform") {
    if (source.scope.kind === "platform" || target.type === "lib") return undefined;
    return {
      rule: `outside platform, only platform libraries (scope:platform, type:lib) may be depended on, not platform type:${target.type}`,
      fix: `${remove}; import a platform library instead (such as the environments config), or move the code you need into a platform library tagged scope:platform, type:lib`,
    };
  }

  if (source.scope.kind === "platform") {
    if (isGlobalLib(target)) return undefined;
    return {
      rule: "platform may depend only on Launchway libraries (packages/), global libraries (libs/) and other platform projects, never on a domain",
      fix: `${remove}; move the shared code to libs/ so platform and the domain can both use it`,
    };
  }

  if (source.scope.kind === "global") {
    if (isGlobalLib(target)) return undefined;
    return {
      rule: "global libraries in libs/ may depend only on other global libraries",
      fix: `${remove}; move the code it needs into libs/, or move ${source.name} into the domain that uses it (domains/<domain>/libs/)`,
    };
  }

  // From here on, the source belongs to a domain.
  const domain = source.scope.domain;

  if (source.type === "contracts") {
    if (isGlobalLib(target)) return undefined;
    return {
      rule: "contracts may depend only on global libraries (libs/), so that any domain can import them",
      fix: `${remove}; define the types the contract needs inside the contract itself, or move them to libs/`,
    };
  }

  if (target.type === "contracts") return undefined;

  if (target.type === "project") {
    const sameDomain = target.scope.kind === "domain" && target.scope.domain === domain;
    return {
      rule: "projects never import other projects, and nothing else imports a project either",
      fix: sameDomain
        ? `${remove}; move the shared code to domains/${domain}/libs/, or call ${target.name}'s API or consume its events`
        : `${remove}; call ${target.name}'s API or consume its events, using the types in its domain's libs/contracts`,
    };
  }

  if (target.scope.kind === "global") {
    if (target.type === "lib") return undefined;
    return {
      rule: `outside libs/, only global libraries (type:lib) may be depended on, not type:${target.type}`,
      fix: `${remove}; if ${target.name} is a shared library, tag it type:lib`,
    };
  }

  if (target.scope.kind === "domain" && target.scope.domain === domain) {
    if (target.type === "lib") return undefined;
    return {
      rule: `a domain may depend on its own libraries (type:lib), not on its type:${target.type}`,
      fix: `${remove}; move the shared code to domains/${domain}/libs/`,
    };
  }

  const other = target.scope.kind === "domain" ? target.scope.domain : "<domain>";
  return {
    rule: "domains never import other domains, except their contracts",
    fix: `${remove}; if several domains need the code, move it to libs/; to use the ${other} domain's data or behaviour, call its API or consume its events, using the types in domains/${other}/libs/contracts`,
  };
}

/** Checks tags and dependency rules. Returns one message per problem; empty means the graph is fine. */
export function checkBoundaries(graph: BoundaryGraph): string[] {
  const messages: string[] = [];
  const tagged = new Map<string, TaggedProject>();

  for (const project of [...graph.projects].sort((a, b) => a.name.localeCompare(b.name))) {
    const parsed = parseTags(project.tags);
    const expected = expectedTags(project.root);
    if (expected === undefined) {
      messages.push(
        `${project.name} (${project.root}) is outside the folders where projects may live: ` +
          `projects live only in ${PROJECT_FOLDERS}, so that the dependency rules know what each one is. ` +
          'Fix: move it into one of those folders (see AGENTS.md, "Layout"), then set the tags that folder requires.',
      );
      continue;
    }
    const fix = (tags: string) => `Fix: set the tags to ${tags} in ${tagsLocation(project)}`;
    if (!parsed.ok) {
      messages.push(
        `${project.name} (${project.root}) ${parsed.problem} [${project.tags.join(", ")}]: ${TAG_HELP}. ` +
          `${fix(formatExpected(expected))}, as its folder requires.`,
      );
      continue;
    }
    const actual = `${scopeTag(parsed.scope)}, type:${parsed.type}`;
    if (scopeTag(parsed.scope) !== expected.scope || !expected.types.includes(parsed.type)) {
      messages.push(
        `${project.name} (${project.root}) has tags ${actual} but its folder requires ${formatExpected(expected)}: ` +
          "tags must match the folder, so that the dependency rules apply to the code where it lives. " +
          `${fix(formatExpected(expected))}; if the code belongs somewhere else, move it to that folder instead.`,
      );
      continue;
    }
    tagged.set(project.name, { ...project, scope: parsed.scope, type: parsed.type });
  }

  const seen = new Set<string>();
  const dependencies = [...graph.dependencies].sort(
    (a, b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target),
  );
  for (const { source, target, targetPackage, undeclaredImport } of dependencies) {
    const key = `${source}\u0000${target}`;
    if (source === target || seen.has(key)) continue;
    seen.add(key);
    const from = tagged.get(source);
    // A Launchway package installed from npm, as in a repository created with Launchway.
    if (from && targetPackage !== undefined && isLaunchwayPackage(targetPackage)) {
      if (from.scope.kind === "launchway") continue;
      const breach = launchwayPackageBreach(from, targetPackage);
      if (breach) {
        messages.push(
          `${describe(from)} must not depend on ${targetPackage} (npm package): ${breach.rule}. Fix: ${breach.fix}.`,
        );
      }
      continue;
    }
    const to = tagged.get(target);
    if (!from || !to) continue; // External packages, or a project whose tags were already reported.
    const breach = findBreach(from, to);
    const hidden = undeclaredImport
      ? ` It imports \`${undeclaredImport.module}\` in ${undeclaredImport.file}:${undeclaredImport.line} without declaring the dependency in ${from.root}/pyproject.toml.`
      : "";
    if (breach) {
      messages.push(
        `${describe(from)} must not depend on ${describe(to)}: ${breach.rule}.${hidden} Fix: ${breach.fix}.`,
      );
    } else if (undeclaredImport) {
      const { module, file, line, distribution } = undeclaredImport;
      messages.push(
        `${from.name} (${from.root}) imports \`${module}\` from ${to.name} in ${file}:${line} but does not declare the dependency, ` +
          "so Nx cannot see it: affected projects, pipelines and these rules would miss it. " +
          `Fix: add "${distribution}" to [project] dependencies in ${from.root}/pyproject.toml, ` +
          `add \`${distribution} = { workspace = true }\` under [tool.uv.sources] there, and run \`uv lock\`.`,
      );
    }
  }
  return messages;
}
