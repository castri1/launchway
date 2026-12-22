// Builds the catalog from the repository: folders, the Nx project graph, CODEOWNERS, OpenAPI
// files, event schemas and contract constants, and the synthesized CloudFormation in each
// project's infra/cdk.out/ (produced by `pnpm synth`).
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type {
  AlarmInfo,
  Api,
  Catalog,
  CodeownersRule,
  Contracts,
  Domain,
  Edge,
  EventInfo,
  Flag,
  FlagRead,
  FunctionInfo,
  Library,
  Project,
  Publication,
  Route,
  Store,
  Subscription,
  SuppressionInfo,
} from "./catalog.ts";
import { CATALOG_VERSION } from "./catalog.ts";
import { ownersOf, parseCodeowners } from "./codeowners.ts";
import { readOpenApi } from "./openapi.ts";
import {
  extractStack,
  type FeatureFlagsFact,
  type StackFacts,
  type StackMetadata,
  type Template,
} from "./templates.ts";

/** A workspace project of the Nx graph, with its workspace dependencies. */
export interface NxNode {
  readonly name: string;
  readonly root: string;
  readonly tags: string[];
}

export interface NxGraph {
  readonly nodes: NxNode[];
  readonly dependencies: { readonly source: string; readonly target: string }[];
}

export interface GenerateInput {
  readonly repoRoot: string;
  readonly graph: NxGraph;
  /** Loads a contracts module (its package entry) to read `{ source, detailType }` constants. */
  readonly importModule?: (file: string) => Promise<Record<string, unknown>>;
}

/** Thrown when a project's infra has no synthesized templates. */
export class MissingSynthError extends Error {
  readonly folders: string[];
  constructor(folders: string[]) {
    super(
      `No synthesized templates (cdk.out/manifest.json) in: ${folders.join(", ")}. Run \`pnpm synth\` first (or \`pnpm knowledge\`, which runs it).`,
    );
    this.folders = folders;
  }
}

const SKIPPED_DIRS = new Set([
  "node_modules",
  ".git",
  ".nx",
  ".venv",
  "cdk.out",
  "dist",
  "out-tsc",
  "coverage",
  "__pycache__",
  ".pytest_cache",
  ".ruff_cache",
]);
const OPENAPI_FILE = /^openapi\.(ya?ml|json)$/;
const DOC_FILES = ["AGENTS.md", "DOMAIN.md", "README.md"];

export async function generateCatalog(input: GenerateInput): Promise<Catalog> {
  const { repoRoot, graph } = input;
  const warnings: string[] = [];
  const codeowners = readCodeowners(repoRoot);
  const domainNames = subfolders(path.join(repoRoot, "domains"));

  const projects: Project[] = [];
  const domains: Domain[] = [];
  const contractEvents: ContractEvent[] = [];
  const environmentOrder: string[] = [];
  const missingSynth: string[] = [];

  for (const domain of domainNames) {
    const domainFolder = `domains/${domain}`;
    const projectFolders = subfolders(path.join(repoRoot, domainFolder, "projects")).map(
      (name) => ({ name, folder: `${domainFolder}/projects/${name}`, domainInfra: false }),
    );
    if (existsSync(path.join(repoRoot, domainFolder, "infra"))) {
      projectFolders.push({
        name: `${domain}-infra`,
        folder: `${domainFolder}/infra`,
        domainInfra: true,
      });
    }

    const domainProjects: Project[] = [];
    let featureFlags: PerEnvironmentFlags = [];
    for (const { name, folder, domainInfra } of projectFolders) {
      const { project, featureFlags: deployed } = await readProject({
        repoRoot,
        graph,
        codeowners,
        domain,
        name,
        folder,
        domainInfra,
        warnings,
        environmentOrder,
        missingSynth,
      });
      domainProjects.push(project);
      if (domainInfra) featureFlags = deployed;
    }
    projects.push(...domainProjects);
    const flagsFile = existsSync(path.join(repoRoot, domainFolder, "infra", "flags.json"))
      ? `${domainFolder}/infra/flags.json`
      : null;

    const contracts = await readContracts(repoRoot, domain, input, warnings, contractEvents);
    domains.push({
      name: domain,
      folder: domainFolder,
      owners: ownersOf(codeowners, `${domainFolder}/`),
      projects: domainProjects.map((p) => p.name).sort(),
      libraries: graph.nodes
        .filter((node) => node.tags.includes(`domain:${domain}`) && isLibrary(node))
        .map((node) => node.name)
        .sort(),
      contracts,
      docs: docsIn(repoRoot, domainFolder),
      flagsFile,
      flags: mergeFlags(domain, flagsFile, featureFlags, warnings),
      flagReaders: [],
    });
  }

  if (missingSynth.length > 0) throw new MissingSynthError(missingSynth.sort());

  // Who reads each domain's flags; a read of flags that aren't deployed is a warning.
  for (const project of projects) {
    for (const read of project.readsFlags) {
      const owner = domains.find((d) => d.name === read.domain);
      if (read.domain === "?") {
        warnings.push(
          `${project.name}: ${read.functions.join(", ")} may read feature flags (appconfig:GetLatestConfiguration), but the template doesn't say which domain's; use DomainFlags.fromDomain(stack, domain).grantRead(fn).`,
        );
      } else if (read.domain !== project.domain) {
        warnings.push(
          `${project.name}: ${read.functions.join(", ")} may read the flags of domain ${read.domain}; a project reads only its own domain's flags.`,
        );
      }
      if (read.domain !== "?" && (owner?.flags.length ?? 0) === 0) {
        warnings.push(
          `${project.name}: ${read.functions.join(", ")} may read the flags of domain ${read.domain}, but domains/${read.domain}/infra deploys no feature flags.`,
        );
      }
    }
  }
  const withReaders = domains.map((domain) => ({
    ...domain,
    flagReaders: projects
      .filter((p) => p.readsFlags.some((read) => read.domain === domain.name))
      .map((p) => p.name)
      .sort(),
  }));

  const events = linkEvents(projects, contractEvents, warnings);
  const edges = buildEdges(events);

  const libraries: Library[] = graph.nodes
    .filter((node) => !projects.some((p) => p.nx.app === node.name || p.nx.infra === node.name))
    .map((node) => readLibrary(repoRoot, node, graph, codeowners))
    .sort(byName);

  return {
    $comment:
      "Generated by `pnpm knowledge` from the code. Do not edit: change the code and run `pnpm knowledge`. Facts without `environments` hold in every environment.",
    version: CATALOG_VERSION,
    environments: environmentOrder,
    domains: withReaders.sort(byName),
    projects: projects
      .map((project) => ({
        ...project,
        publishes: events
          .filter((event) => event.producers.includes(project.name))
          .map(
            (event): Publication => ({
              event: event.name,
              source: event.source ?? "?",
              schema: event.schema,
            }),
          ),
      }))
      .sort(byName),
    libraries,
    events,
    edges,
    codeowners,
    warnings: [...new Set(warnings)].sort(),
  };
}

interface ReadProjectInput {
  readonly repoRoot: string;
  readonly graph: NxGraph;
  readonly codeowners: CodeownersRule[];
  readonly domain: string;
  readonly name: string;
  readonly folder: string;
  readonly domainInfra: boolean;
  readonly warnings: string[];
  readonly environmentOrder: string[];
  readonly missingSynth: string[];
}

/** Feature-flags profiles of one project's stacks, per environment, in deployment order. */
type PerEnvironmentFlags = { environment: string; profiles: FeatureFlagsFact[] }[];

async function readProject(
  input: ReadProjectInput,
): Promise<{ project: Project; featureFlags: PerEnvironmentFlags }> {
  const { repoRoot, graph, folder, name, domain, warnings } = input;
  const appFolder = input.domainInfra ? null : `${folder}/app`;
  const infraFolder = input.domainInfra ? folder : `${folder}/infra`;
  const appNode = graph.nodes.find((node) => node.root === appFolder);
  const infraNode = graph.nodes.find((node) => node.root === infraFolder);
  const ownNames = new Set([appNode?.name, infraNode?.name].filter((n) => n !== undefined));

  let language: Project["language"] = "none";
  if (appFolder && existsSync(path.join(repoRoot, appFolder, "pyproject.toml"))) {
    language = "python";
  } else if (appFolder && existsSync(path.join(repoRoot, appFolder, "package.json"))) {
    language = "typescript";
  }

  // Synthesized stacks, in the manifest's (deployment) order.
  const stacks: { name: string; environment: string; facts: StackFacts }[] = [];
  const manifestFile = path.join(repoRoot, infraFolder, "cdk.out", "manifest.json");
  if (existsSync(manifestFile)) {
    const manifest = readJson(manifestFile) as {
      artifacts?: Record<
        string,
        {
          type?: string;
          properties?: { templateFile?: string; tags?: Record<string, string> };
          additionalMetadataFile?: string;
        }
      >;
    };
    for (const [stackName, artifact] of Object.entries(manifest.artifacts ?? {})) {
      if (artifact.type !== "aws:cloudformation:stack") continue;
      const outDir = path.dirname(manifestFile);
      const template = readJson(
        path.join(outDir, artifact.properties?.templateFile ?? `${stackName}.template.json`),
      ) as Template;
      const metadataFile = path.join(
        outDir,
        artifact.additionalMetadataFile ?? `${stackName}.metadata.json`,
      );
      const metadata = (existsSync(metadataFile) ? readJson(metadataFile) : {}) as StackMetadata;
      const environment =
        artifact.properties?.tags?.environment ?? stackName.split("-").at(-1) ?? stackName;
      if (!input.environmentOrder.includes(environment)) input.environmentOrder.push(environment);
      stacks.push({
        name: stackName,
        environment,
        facts: extractStack(template, metadata, {
          stackName,
          repoRoot,
          projectFolder: folder,
        }),
      });
    }
  } else if (existsSync(path.join(repoRoot, infraFolder, "main.ts"))) {
    input.missingSynth.push(infraFolder);
  }
  const envs = stacks.map((s) => s.environment);
  const perEnv = <T>(pick: (facts: StackFacts) => T[]) =>
    stacks.map((s) => ({ environment: s.environment, items: pick(s.facts) }));

  // Data stores: protection flags become the list of environments that have them.
  const storeFlags = new Map<string, { deletion: string[]; pitr: string[] }>();
  for (const stack of stacks) {
    for (const store of stack.facts.stores) {
      const flags = storeFlags.get(store.id) ?? { deletion: [], pitr: [] };
      if (store.deletionProtection) flags.deletion.push(stack.environment);
      if (store.pointInTimeRecovery) flags.pitr.push(stack.environment);
      storeFlags.set(store.id, flags);
    }
  }
  const stores: Store[] = mergeByEnvironment(
    perEnv((facts) =>
      facts.stores.map(({ deletionProtection: _d, pointInTimeRecovery: _p, ...rest }) => rest),
    ),
    envs,
    (store) => store.id,
  ).map((store) => {
    const flags = storeFlags.get(store.id);
    return store.type === "dynamodb-table" || store.type.startsWith("rds-")
      ? {
          ...store,
          deletionProtection: flags?.deletion ?? [],
          pointInTimeRecovery: flags?.pitr ?? [],
        }
      : store;
  });

  const functions: FunctionInfo[] = mergeByEnvironment(
    perEnv((facts) => facts.functions.map(({ readsFlagsOf: _r, ...rest }) => rest)),
    envs,
    (fn) => fn.id,
  );
  // Flag reads, merged over the environments: domain → functions.
  const flagReads = new Map<string, Set<string>>();
  for (const stack of stacks) {
    for (const fn of stack.facts.functions) {
      if (fn.readsFlagsOf === null) continue;
      const readers = flagReads.get(fn.readsFlagsOf) ?? new Set<string>();
      readers.add(fn.id);
      flagReads.set(fn.readsFlagsOf, readers);
    }
  }
  const readsFlags: FlagRead[] = [...flagReads.entries()]
    .map(([domain, readers]) => ({ domain, functions: [...readers].sort() }))
    .sort((a, b) => a.domain.localeCompare(b.domain));
  const alarms: AlarmInfo[] = mergeByEnvironment(
    perEnv((facts) => facts.alarms),
    envs,
    (alarm) => alarm.id,
  );
  const suppressions: SuppressionInfo[] = mergeByEnvironment(
    perEnv((facts) => facts.suppressions),
    envs,
    (s) => `${s.resource} ${s.rule}`,
  );
  const subscriptions: Subscription[] = mergeByEnvironment(
    perEnv((facts) =>
      facts.subscriptions.map(({ problems, ...rest }) => {
        for (const problem of problems) {
          warnings.push(`${name}: subscription ${rest.name}: ${problem}`);
        }
        return rest;
      }),
    ),
    envs,
    (s) => s.name,
  );
  for (const fn of functions) {
    if (fn.publishesAs === "?") {
      warnings.push(
        `${name}: function ${fn.id} may call events:PutEvents but has no literal EVENT_SOURCE variable; use PlatformBus.grantPublish() so the catalog can tell which events it publishes.`,
      );
    }
  }

  const { apis, routes } = readApis({
    repoRoot,
    name,
    domain,
    folder,
    infraFolder,
    envs,
    perEnvRoutes: perEnv((facts) => facts.routes),
    perEnvApis: perEnv((facts) => facts.restApis),
    warnings,
  });
  // Route triggers read `POST / (api Api/Api)` in a template; show the public path instead.
  const functionsWithRoutes = functions.map((fn) => ({
    ...fn,
    triggers: fn.triggers
      .map((trigger) => {
        const match = /^(\S+) (\S+) \(api (.+)\)$/.exec(trigger);
        const api = apis.find((a) => a.id === match?.[3]);
        if (!match || !api || api.basePath === null) return trigger;
        return `${match[1]} ${toPublicPath(api.basePath, match[2] ?? "/")}`;
      })
      .sort(),
  }));

  const dependsOn = new Set<string>();
  const dependents = new Set<string>();
  for (const dep of graph.dependencies) {
    if (ownNames.has(dep.source) && !ownNames.has(dep.target)) dependsOn.add(dep.target);
    if (ownNames.has(dep.target) && !ownNames.has(dep.source)) dependents.add(dep.source);
  }

  const project: Project = {
    name,
    domain,
    folder,
    language,
    owners: ownersOf(input.codeowners, `${folder}/`),
    docs: docsIn(repoRoot, folder),
    nx: {
      ...(appNode ? { app: appNode.name } : {}),
      ...(infraNode ? { infra: infraNode.name } : {}),
    },
    stacks: stacks.map((s) => s.name),
    apis,
    routes,
    publishes: [],
    subscriptions,
    functions: functionsWithRoutes,
    stores,
    alarms,
    suppressions,
    readsFlags,
    dependsOn: [...dependsOn].sort(),
    dependents: [...dependents].sort(),
  };
  const featureFlags = stacks.map((s) => ({
    environment: s.environment,
    profiles: s.facts.featureFlags,
  }));
  return { project, featureFlags };
}

/**
 * A domain's flags from the feature-flags profiles its infra's stacks deploy: one entry per
 * flag, with its value in each environment.
 */
function mergeFlags(
  domain: string,
  flagsFile: string | null,
  perEnvironment: PerEnvironmentFlags,
  warnings: string[],
): Flag[] {
  const infra = `${domain}-infra`;
  const flags = new Map<
    string,
    { description: string | null; environments: Record<string, boolean> }
  >();
  const withProfile: string[] = [];
  for (const { environment, profiles } of perEnvironment) {
    if (profiles.length > 0) withProfile.push(environment);
    if (profiles.length > 1) {
      warnings.push(
        `${infra}: ${profiles.length} feature-flags profiles in ${environment} (${profiles.map((p) => p.id).join(", ")}); a domain has one.`,
      );
    }
    for (const profile of profiles) {
      for (const problem of profile.problems) {
        warnings.push(
          `${infra}: feature-flags profile ${profile.id} in ${environment}: ${problem}.`,
        );
      }
      for (const flag of profile.flags) {
        const entry = flags.get(flag.name) ?? { description: flag.description, environments: {} };
        if (entry.description !== flag.description) {
          warnings.push(
            `${infra}: flag ${flag.name} has a different description in ${environment}.`,
          );
        }
        entry.environments[environment] = flag.enabled;
        flags.set(flag.name, entry);
      }
    }
  }
  if (flagsFile !== null && withProfile.length === 0) {
    warnings.push(
      `${infra}: ${flagsFile} exists, but no synthesized template of ${infra} has a feature-flags profile (AWS.AppConfig.FeatureFlags); create it with new DomainFlags(stack, "Flags", { file }) in the domain's infra.`,
    );
  } else if (withProfile.length > 0 && withProfile.length < perEnvironment.length) {
    warnings.push(`${infra}: feature flags are deployed only in ${withProfile.join(", ")}.`);
  }
  return [...flags.entries()].map(([name, entry]) => ({ name, ...entry })).sort(byName);
}

interface ReadApisInput {
  readonly repoRoot: string;
  readonly name: string;
  readonly domain: string;
  readonly folder: string;
  readonly infraFolder: string;
  readonly envs: string[];
  readonly perEnvRoutes: { environment: string; items: StackFacts["routes"] }[];
  readonly perEnvApis: { environment: string; items: StackFacts["restApis"] }[];
  readonly warnings: string[];
}

/** REST APIs with their base paths, and routes from the templates merged with openapi.yaml. */
function readApis(input: ReadApisInput): { apis: Api[]; routes: Route[] } {
  const { repoRoot, name, domain, folder, warnings } = input;
  const openapiFiles = findFiles(repoRoot, folder, (file) => OPENAPI_FILE.test(file));
  const declared = findProjectApis(repoRoot, input.infraFolder);

  const apiIds = new Map<string, { mapped: Set<string>; environments: string[] }>();
  for (const { environment, items } of input.perEnvApis) {
    for (const api of items) {
      const entry = apiIds.get(api.id) ?? { mapped: new Set(), environments: [] };
      if (api.mappedBasePath !== null) entry.mapped.add(api.mappedBasePath);
      entry.environments.push(environment);
      apiIds.set(api.id, entry);
    }
  }
  if (apiIds.size > 1 && openapiFiles.length > 0) {
    warnings.push(
      `${name}: ${apiIds.size} REST APIs and ${openapiFiles.length} OpenAPI file(s); routes are not matched to OpenAPI operations.`,
    );
  }
  if (apiIds.size === 0 && openapiFiles.length > 0) {
    warnings.push(
      `${name}: ${openapiFiles.join(", ")} documents an API, but the synthesized templates have no REST API.`,
    );
  }

  const apis: Api[] = [];
  const routes: Route[] = [];
  for (const [id, entry] of [...apiIds.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    let basePath: string | null = null;
    let basePathFrom = "unknown: no API mapping in the templates and no ProjectApi in the infra";
    if (entry.mapped.size === 1) {
      basePath = [...entry.mapped][0] ?? null;
      basePathFrom = "template (API mapping on the custom domain)";
    } else {
      const projectApi = declared.find((d) => id === `${d.id}/Api` || id.endsWith(`/${d.id}/Api`));
      if (projectApi) {
        basePath = projectApi.basePath ?? domain;
        basePathFrom = projectApi.basePath
          ? `${projectApi.location} (ProjectApi basePath)`
          : `${projectApi.location} (ProjectApi default: the domain)`;
      }
    }
    const openapi = apiIds.size === 1 ? (openapiFiles[0] ?? null) : null;
    const document = openapi
      ? readOpenApi(readFileSync(path.join(repoRoot, openapi), "utf8"))
      : null;
    if (document && basePath !== null && document.serverPath !== null) {
      if (document.serverPath !== `/${basePath}`) {
        warnings.push(
          `${name}: ${openapi} servers[0] path is ${document.serverPath}, but the API's base path is /${basePath}.`,
        );
      }
    }
    apis.push({
      id,
      basePath,
      basePathFrom,
      openapi,
      ...(entry.environments.length < input.envs.length
        ? { environments: entry.environments }
        : {}),
    });

    const deployed = mergeByEnvironment(
      input.perEnvRoutes.map(({ environment, items }) => ({
        environment,
        items: items.filter((r) => r.restApi === id),
      })),
      input.envs,
      (r) => `${r.relativePath} ${r.method}`,
    );
    const publicPath = (relative: string) => toPublicPath(basePath, relative);
    const operations = document?.operations ?? [];
    for (const route of deployed) {
      const operation = operations.find(
        (op) => op.method === route.method && op.relativePath === route.relativePath,
      );
      if (document && !operation) {
        warnings.push(
          `${name}: ${route.method} ${publicPath(route.relativePath)} is deployed but not in ${openapi}.`,
        );
      }
      routes.push({
        method: route.method,
        path: publicPath(route.relativePath),
        relativePath: route.relativePath,
        auth: route.auth,
        handler: route.handler,
        bodyValidated: route.bodyValidated,
        operationId: operation?.operationId ?? null,
        summary: operation?.summary ?? null,
        deployed: true,
        documented: operation !== undefined,
        ...(route.environments ? { environments: route.environments } : {}),
      });
    }
    for (const operation of operations) {
      if (
        deployed.some(
          (r) => r.method === operation.method && r.relativePath === operation.relativePath,
        )
      ) {
        continue;
      }
      warnings.push(
        `${name}: ${operation.method} ${publicPath(operation.relativePath)} is in ${openapi} but not deployed by the infra.`,
      );
      routes.push({
        method: operation.method,
        path: publicPath(operation.relativePath),
        relativePath: operation.relativePath,
        auth: null,
        handler: null,
        bodyValidated: false,
        operationId: operation.operationId,
        summary: operation.summary,
        deployed: false,
        documented: true,
      });
    }
  }
  routes.sort((a, b) => `${a.path} ${a.method}`.localeCompare(`${b.path} ${b.method}`));
  return { apis, routes };
}

/** `new ProjectApi(scope, "Id", { basePath: "…" })` calls in the infra's TypeScript files. */
function findProjectApis(
  repoRoot: string,
  infraFolder: string,
): { id: string; basePath: string | null; location: string }[] {
  const found: { id: string; basePath: string | null; location: string }[] = [];
  const files = findFiles(
    repoRoot,
    infraFolder,
    (file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && !file.endsWith(".d.ts"),
  );
  const call = /new\s+ProjectApi\(\s*[\w.]+\s*,\s*["'`]([^"'`]+)["'`]\s*(?:,\s*\{([^}]*)\})?/g;
  for (const file of files) {
    const text = readFileSync(path.join(repoRoot, file), "utf8");
    for (const match of text.matchAll(call)) {
      const basePath = /basePath:\s*["'`]([^"'`]+)["'`]/.exec(match[2] ?? "")?.[1] ?? null;
      found.push({
        id: match[1] ?? "",
        basePath: basePath?.replace(/^\/+|\/+$/g, "") ?? null,
        location: file,
      });
    }
  }
  return found;
}

interface ContractEvent {
  readonly name: string;
  readonly source: string | null;
  readonly domain: string;
  readonly schema: string | null;
}

async function readContracts(
  repoRoot: string,
  domain: string,
  input: GenerateInput,
  warnings: string[],
  out: ContractEvent[],
): Promise<Contracts | null> {
  const folder = `domains/${domain}/libs/contracts`;
  const openapi = findFiles(repoRoot, `domains/${domain}`, (file) => OPENAPI_FILE.test(file));
  if (!existsSync(path.join(repoRoot, folder))) {
    return openapi.length > 0 ? { folder: "", events: [], schemas: [], openapi } : null;
  }
  const schemas = findFiles(repoRoot, `${folder}/events`, (file) => file.endsWith(".schema.json"));

  // Each schema names its event and source with `x-launchway-detail-type` and
  // `x-launchway-source`; `title` and the contracts package's `{ source, detailType }`
  // constants are the fallbacks.
  const parsed = schemas.map((schema) => {
    const json = readJson(path.join(repoRoot, schema)) as Record<string, unknown>;
    const declared = json["x-launchway-detail-type"] ?? json.title;
    const source = json["x-launchway-source"];
    return {
      schema,
      name:
        typeof declared === "string" ? declared : pascalCase(path.basename(schema, ".schema.json")),
      named: typeof declared === "string",
      source: typeof source === "string" ? source : null,
    };
  });
  const constants =
    parsed.some((p) => p.source === null) && input.importModule
      ? await readSourceConstants(repoRoot, folder, domain, input.importModule, warnings)
      : new Map<string, string>();

  const events: string[] = [];
  for (const { schema, name, named, source: declared } of parsed) {
    if (!named) {
      warnings.push(`${schema} has no "title"; the event name ${name} comes from the file name.`);
    }
    const source = declared ?? constants.get(name) ?? null;
    if (source === null) {
      warnings.push(
        `${domain}: event ${name} (${schema}) declares no "x-launchway-source", so its producer is only known from subscriptions.`,
      );
    }
    events.push(name);
    out.push({ name, source, domain, schema });
  }
  return { folder, events: events.sort(), schemas, openapi };
}

/** `{ source, detailType }` constants exported by a contracts package (Node runs its TypeScript). */
async function readSourceConstants(
  repoRoot: string,
  folder: string,
  domain: string,
  load: (file: string) => Promise<Record<string, unknown>>,
  warnings: string[],
): Promise<Map<string, string>> {
  const constants = new Map<string, string>();
  const packageFile = path.join(repoRoot, folder, "package.json");
  if (!existsSync(packageFile)) return constants;
  const pkg = readJson(packageFile) as {
    exports?: Record<string, { default?: string; import?: string } | string>;
    main?: string;
  };
  const entry = pkg.exports?.["."];
  const relative =
    typeof entry === "string" ? entry : (entry?.default ?? entry?.import ?? pkg.main);
  if (!relative) return constants;
  try {
    const module = await load(path.join(repoRoot, folder, relative));
    for (const value of Object.values(module)) {
      const v = value as { source?: unknown; detailType?: unknown } | null;
      if (v && typeof v.source === "string" && typeof v.detailType === "string") {
        constants.set(v.detailType, v.source);
      }
    }
  } catch (error) {
    warnings.push(
      `${domain}: could not load ${folder}/${relative} to read event sources: ${(error as Error).message}`,
    );
  }
  return constants;
}

/** Events from the contracts and the subscriptions, with their producers and consumers. */
function linkEvents(
  projects: Project[],
  contractEvents: ContractEvent[],
  warnings: string[],
): EventInfo[] {
  const sourcesOf = (project: Project): Set<string> =>
    new Set(
      project.functions
        .map((fn) => fn.publishesAs)
        .filter((s): s is string => s !== null)
        .map((s) => (s === "?" ? `${project.domain}.${project.name}` : s)),
    );
  const publishers = projects.map((project) => ({ project, sources: sourcesOf(project) }));

  const events = new Map<
    string,
    { name: string; source: string | null; domain: string | null; schema: string | null }
  >();
  const key = (source: string | null, name: string) => `${source ?? "?"}\u0000${name}`;
  for (const event of contractEvents) events.set(key(event.source, event.name), { ...event });
  for (const project of projects) {
    for (const subscription of project.subscriptions) {
      for (const { source, detailType } of subscription.events) {
        if (detailType === null) continue;
        const k = key(source, detailType);
        if (events.has(k)) continue;
        // A contract event whose source is unknown takes the subscribed source.
        const unknown = events.get(key(null, detailType));
        if (unknown) {
          events.delete(key(null, detailType));
          events.set(k, { ...unknown, source });
          continue;
        }
        warnings.push(
          `${project.name} subscribes to ${detailType} from ${source}, which has no JSON Schema in any domain's libs/contracts/events.`,
        );
        events.set(k, {
          name: detailType,
          source,
          domain: source.split(".")[0] ?? null,
          schema: null,
        });
      }
    }
  }

  const result: EventInfo[] = [];
  for (const event of events.values()) {
    const producers = publishers
      .filter(({ sources }) => event.source !== null && sources.has(event.source))
      .map(({ project }) => project.name)
      .sort();
    const consumers = projects
      .flatMap((project) =>
        project.subscriptions
          .filter((s) =>
            s.events.some(
              (e) =>
                e.source === event.source && (e.detailType === null || e.detailType === event.name),
            ),
          )
          .map((s) => ({ project: project.name, subscription: s.name })),
      )
      .sort((a, b) =>
        `${a.project} ${a.subscription}`.localeCompare(`${b.project} ${b.subscription}`),
      );
    if (producers.length === 0) {
      warnings.push(
        `${event.name} (source ${event.source ?? "unknown"}): no project has events:PutEvents with that EVENT_SOURCE.`,
      );
    }
    result.push({ ...event, producers, consumers });
  }

  for (const { project, sources } of publishers) {
    for (const source of sources) {
      if (![...events.values()].some((e) => e.source === source)) {
        warnings.push(
          `${project.name} may publish to the bus as ${source}, but no event schema or subscription names that source.`,
        );
      }
    }
  }
  return result.sort((a, b) => `${a.name} ${a.source}`.localeCompare(`${b.name} ${b.source}`));
}

function buildEdges(events: EventInfo[]): Edge[] {
  const edges: Edge[] = [];
  for (const event of events) {
    for (const consumer of event.consumers) {
      for (const producer of event.producers) {
        edges.push({
          producer,
          event: event.name,
          source: event.source ?? "?",
          consumer: consumer.project,
          subscription: consumer.subscription,
        });
      }
    }
  }
  return edges.sort((a, b) =>
    `${a.producer} ${a.event} ${a.consumer} ${a.subscription}`.localeCompare(
      `${b.producer} ${b.event} ${b.consumer} ${b.subscription}`,
    ),
  );
}

function readLibrary(
  repoRoot: string,
  node: NxNode,
  graph: NxGraph,
  codeowners: CodeownersRule[],
): Library {
  const type = node.tags.find((t) => t.startsWith("type:"))?.slice(5);
  const scope =
    node.tags.find((t) => t.startsWith("domain:"))?.slice(7) ??
    node.tags.find((t) => t.startsWith("scope:"))?.slice(6) ??
    "?";
  const kind: Library["kind"] =
    type === "contracts"
      ? "contracts"
      : type === "tool"
        ? "tool"
        : type === "lib"
          ? "lib"
          : "platform";
  return {
    name: node.name,
    folder: node.root,
    language: existsSync(path.join(repoRoot, node.root, "pyproject.toml"))
      ? "python"
      : "typescript",
    kind,
    scope,
    owners: ownersOf(codeowners, `${node.root}/`),
    dependents: graph.dependencies
      .filter((d) => d.target === node.name && d.source !== node.name)
      .map((d) => d.source)
      .filter((v, i, all) => all.indexOf(v) === i)
      .sort(),
  };
}

/** `/<basePath><relative>`, such as `/orders` for `/` and `/orders/{orderId}` for `/{orderId}`. */
function toPublicPath(basePath: string | null, relative: string): string {
  if (basePath === null) return relative;
  return `/${basePath}${relative === "/" ? "" : relative}`.replace(/\/{2,}/g, "/");
}

function isLibrary(node: NxNode): boolean {
  return node.tags.includes("type:lib") || node.tags.includes("type:contracts");
}

/**
 * Merges the same fact from several environments: equal facts become one entry, and an entry
 * that is not in every environment lists the ones it is in.
 */
export function mergeByEnvironment<T extends object>(
  perEnvironment: { environment: string; items: T[] }[],
  allEnvironments: string[],
  keyOf: (item: T) => string,
): (T & { environments?: string[] })[] {
  const merged = new Map<string, { item: T; environments: string[] }>();
  for (const { environment, items } of perEnvironment) {
    for (const item of items) {
      const k = `${keyOf(item)}\u0000${stableStringify(item)}`;
      const entry = merged.get(k) ?? { item, environments: [] };
      if (!entry.environments.includes(environment)) entry.environments.push(environment);
      merged.set(k, entry);
    }
  }
  return [...merged.values()]
    .map(({ item, environments }) =>
      environments.length === allEnvironments.length ? item : { ...item, environments },
    )
    .sort((a, b) => {
      const byKey = keyOf(a).localeCompare(keyOf(b));
      return byKey !== 0 ? byKey : stableStringify(a).localeCompare(stableStringify(b));
    });
}

function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
      : v,
  );
}

function readCodeowners(repoRoot: string): CodeownersRule[] {
  for (const candidate of [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"]) {
    const file = path.join(repoRoot, candidate);
    if (existsSync(file)) return parseCodeowners(readFileSync(file, "utf8"));
  }
  return [];
}

function docsIn(repoRoot: string, folder: string): string[] {
  return DOC_FILES.filter((name) => existsSync(path.join(repoRoot, folder, name)))
    .map((name) => `${folder}/${name}`)
    .sort();
}

function subfolders(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => !name.startsWith(".") && statSync(path.join(dir, name)).isDirectory())
    .sort();
}

/** Repository-relative files under a folder whose base name passes the test, sorted. */
function findFiles(repoRoot: string, folder: string, test: (base: string) => boolean): string[] {
  const found: string[] = [];
  const walk = (relative: string) => {
    const dir = path.join(repoRoot, relative);
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIPPED_DIRS.has(entry.name)) continue;
      const child = `${relative}/${entry.name}`;
      if (entry.isDirectory()) walk(child);
      else if (test(entry.name)) found.push(child);
    }
  };
  walk(folder);
  return found.sort();
}

function readJson(file: string): unknown {
  return JSON.parse(readFileSync(file, "utf8"));
}

function pascalCase(text: string): string {
  return text.replace(/(^|[-_])([a-z0-9])/g, (_m, _sep, c: string) => c.toUpperCase());
}

function byName<T extends { name: string }>(a: T, b: T): number {
  return a.name.localeCompare(b.name);
}

/** Imports a module by absolute path (Node runs TypeScript directly). */
export async function importModule(file: string): Promise<Record<string, unknown>> {
  return (await import(pathToFileURL(file).href)) as Record<string, unknown>;
}
