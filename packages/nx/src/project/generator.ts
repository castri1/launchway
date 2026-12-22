/**
 * `pnpm new project <domain> <name> --kind api|worker --lang ts|python`
 * (`nx g @launchway/nx:project <domain> <name> …`): a new project with its app, its CDK infra
 * (which gets its own pipeline automatically) and a README with Well-Architected notes.
 *
 * - api: a REST API through `ProjectApi`, at `/<domain>/<name>`, with one authenticated
 *   `GET /health` route, its handler, its OpenAPI file and tests.
 * - worker: an `EventSubscription` on the shared bus delivering one contract event to a
 *   `QueueWorker`, with the handler and tests. `--event` names the event: `EventName` in the
 *   project's domain, or `<domain>/EventName` in another domain (contracts are the one thing
 *   domains may import from each other).
 */
import path from "node:path";
import { type GeneratorCallback, generateFiles, type Tree } from "@nx/devkit";
import { type EventRef, exampleOf, findEvent } from "../shared/events.ts";
import { launchwayDependencySpecifier, launchwayTsReference } from "../shared/launchway.ts";
import { checkProjectName, domainNames, snakeCase } from "../shared/names.ts";
import {
  CHECK_STEPS,
  formatSteps,
  PNPM_INSTALL,
  runSteps,
  UV_LOCK,
  writtenFiles,
} from "../shared/tasks.ts";
import {
  addProjectToDomainGuide,
  addRootTsReference,
  addUvMember,
  requireDomain,
  requireFreeProjectNames,
  uvPackageNames,
} from "../shared/workspace.ts";

export type Kind = "api" | "worker";
export type Lang = "ts" | "python";

export interface ProjectOptions {
  readonly domain: string;
  readonly name: string;
  readonly kind: Kind;
  readonly lang: Lang;
  readonly event?: string;
  readonly description?: string;
}

const KINDS: readonly Kind[] = ["api", "worker"];
const LANGS: readonly Lang[] = ["ts", "python"];

export default async function projectGenerator(
  tree: Tree,
  options: ProjectOptions,
): Promise<GeneratorCallback> {
  const { domain, name: project, kind, lang } = options;
  requireDomain(tree, domain);
  checkProjectName(project);
  if (!KINDS.includes(kind)) {
    throw new Error(`Unknown --kind "${kind}": use api or worker.`);
  }
  if (!LANGS.includes(lang)) {
    throw new Error(`Unknown --lang "${lang}": use ts or python.`);
  }
  const root = `domains/${domain}/projects/${project}`;
  if (tree.exists(root)) {
    throw new Error(`The project ${root} already exists. Choose another name.`);
  }
  const infraProject = `${project}-infra`;
  requireFreeProjectNames(
    tree,
    [project, infraProject, `@${domain}/${project}`, `@${domain}/${infraProject}`],
    `Choose another name, such as ${domain}-${project}.`,
  );
  const pythonPackage = `${domain}-${project}`;
  if (lang === "python") {
    const taken = uvPackageNames(tree).get(pythonPackage);
    if (taken !== undefined) {
      throw new Error(
        `The Python package name "${pythonPackage}" is already used by ${taken}. Choose another project name.`,
      );
    }
  }

  const event = eventFor(tree, options);
  const example = event ? exampleOf(event.schema) : { value: {}, complete: true };
  const pythonModule = snakeCase(pythonPackage);
  const description =
    options.description?.trim() ||
    (kind === "api"
      ? `REST API of the ${domain} domain.`
      : `Worker of the ${domain} domain: handles ${event?.name} events.`);
  const substitutions = {
    domain,
    project,
    kind,
    lang,
    langName: lang === "ts" ? "TypeScript" : "Python",
    description,
    userDescription: options.description?.trim() ?? "",
    infraProject,
    basePath: `${domain}/${project}`,
    pythonPackage,
    pythonModule,
    event: event ?? null,
    eventSnake: event ? snakeCase(event.file) : "",
    subscriptionName: event
      ? event.domain === domain
        ? event.file
        : `${event.domain}-${event.file}`
      : "",
    // The tsconfig reference to the event's contracts, as Nx's TypeScript sync writes it.
    contractsReference: event
      ? event.domain === domain
        ? "../../../libs/contracts"
        : `../../../../${event.domain}/libs/contracts`
      : "",
    // How the infra and the app depend on the Launchway packages (shared/launchway.ts).
    cdkPatternsSpecifier: launchwayDependencySpecifier(tree, "@launchway/cdk-patterns"),
    cdkPatternsReference:
      launchwayTsReference(tree, `${root}/infra`, "@launchway/cdk-patterns") ?? "",
    commonSpecifier: launchwayDependencySpecifier(tree, "@launchway/common"),
    commonReference: launchwayTsReference(tree, `${root}/app`, "@launchway/common") ?? "",
    exampleJson: JSON.stringify(example.value),
    examplePython: pythonLiteral(example.value),
    exampleComplete: example.complete,
    handler: handlerName(kind, lang, pythonModule),
    runtime: lang === "ts" ? "nodejs26.x" : "python3.15",
  };

  const files = path.join(import.meta.dirname, "files");
  generateFiles(tree, path.join(files, "readme"), root, substitutions);
  generateFiles(tree, path.join(files, "infra"), `${root}/infra`, substitutions);
  generateFiles(tree, path.join(files, `app-${lang}-${kind}`), `${root}/app`, substitutions);

  addRootTsReference(tree, `${root}/infra`);
  if (lang === "ts") addRootTsReference(tree, `${root}/app`);
  else addUvMember(tree, `${root}/app`);
  addProjectToDomainGuide(
    tree,
    domain,
    `| [\`${project}\`](projects/${project}/README.md) (${substitutions.langName}) | ${
      kind === "api"
        ? `REST API under \`/${substitutions.basePath}\``
        : `Handles \`${event?.name}\` from \`${event?.source}\``
    } |`,
  );

  const next = [
    costNotice(kind),
    COMPUTE_NOTICE,
    `Describe the project in ${root}/README.md and its row in domains/${domain}/AGENTS.md.`,
  ];
  if (!example.complete) {
    next.push(
      `Make the example event in the app's tests valid: the generator could not satisfy every rule of ${event?.schemaPath}.`,
    );
  }
  return runSteps(
    tree,
    [PNPM_INSTALL, ...(lang === "python" ? UV_LOCK : []), ...formatSteps(writtenFiles(tree))],
    [...next, ...CHECK_STEPS],
  );
}

function eventFor(tree: Tree, options: ProjectOptions): EventRef | undefined {
  if (options.kind === "api") {
    if (options.event) {
      throw new Error(
        "--event is only for --kind worker. An API publishes events with PlatformBus.of(stack).grantPublish(fn) in its infra.",
      );
    }
    return undefined;
  }
  if (!options.event) {
    throw new Error(
      `A worker subscribes to one event: pass --event <EventName> (an event of ${options.domain}) or --event <domain>/<EventName> (another domain's). Create a new event with \`pnpm new event ${options.domain} <EventName> --producer <project>\`.`,
    );
  }
  const event = findEvent(tree, options.event, options.domain);
  if (options.lang === "python") {
    const contracts = uvPackageNames(tree).get(domainNames(event.domain).contractsPythonPackage);
    if (contracts === undefined) {
      throw new Error(
        `The ${event.domain} domain's contracts have no Python package (${domainNames(event.domain).contractsPythonPackage}) in the uv workspace, so a Python worker can't read ${event.name}. Use --lang ts, or add the Python contracts package (see domains/orders/libs/contracts/python).`,
      );
    }
  }
  return event;
}

function handlerName(kind: Kind, lang: Lang, pythonModule: string): string {
  if (lang === "ts") return kind === "api" ? "index.getHealth" : "index.handler";
  return `${pythonModule}.handler.${kind === "api" ? "get_health" : "handle"}`;
}

/** A JSON value as a Python literal. */
export function pythonLiteral(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (value === true) return "True";
  if (value === false) return "False";
  if (typeof value === "number" || typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(pythonLiteral).join(", ")}]`;
  const entries = Object.entries(value as Record<string, unknown>).map(
    ([key, item]) => `${JSON.stringify(key)}: ${pythonLiteral(item)}`,
  );
  return `{${entries.join(", ")}}`;
}

/** Printed after a project is generated: where its pipeline steps run and how to change it. */
export const COMPUTE_NOTICE =
  'Compute: its pipeline steps run on the repository\'s default (platform/config, pipelines.compute). If a step fails for lack of memory, disk or a tool, its log says which line to change: launchway.compute in infra/package.json (platform/pipelines/README.md, "Compute"). `pnpm release:compute` shows what each step costs.';

/** The alarms each kind of project gets from the patterns (CloudWatch: 10 free per account). */
export const ALARMS_PER_KIND = { api: 2, worker: 3 } as const;

/**
 * The cost line printed first after a project is generated. Alarms are the project's only
 * possible fixed cost, and AGENTS.md hard rule 2 needs a person's yes for it.
 */
export function costNotice(kind: "api" | "worker"): string {
  const alarms = ALARMS_PER_KIND[kind];
  return `Cost: this project adds ${alarms} CloudWatch alarms per environment. They are free within each account's first 10 alarms, then $0.10 a month each. An agent tells the person and gets a clear yes before merging.`;
}
