/**
 * `pnpm new event <domain> <EventName>` (`nx g @launchway/nx:event <domain> <EventName>`): a new
 * event in the domain's contracts. Writes a minimal JSON Schema for the event's `detail`, exports
 * the generated names from the TypeScript and Python packages, then (after the files are
 * written) runs the contracts' generate script and formats the result.
 */
import { type GeneratorCallback, logger, type Tree } from "@nx/devkit";
import { contractsFolder, eventsFolder, listEvents, SCHEMA_SUFFIX } from "../shared/events.ts";
import {
  camelCase,
  checkEventName,
  checkProjectName,
  constantCase,
  domainNames,
  kebabCase,
  snakeCase,
} from "../shared/names.ts";
import { CHECK_STEPS, formatSteps, runSteps, writtenFiles } from "../shared/tasks.ts";
import { listFolders, requireDomain } from "../shared/workspace.ts";

export interface EventOptions {
  readonly domain: string;
  readonly name: string;
  readonly producer?: string;
  readonly description?: string;
}

export default async function eventGenerator(
  tree: Tree,
  options: EventOptions,
): Promise<GeneratorCallback> {
  const { domain, name } = options;
  requireDomain(tree, domain);
  checkEventName(name);
  const contracts = contractsFolder(domain);
  if (!tree.exists(`${contracts}/package.json`)) {
    throw new Error(
      `The ${domain} domain has no contracts package (${contracts}). Domains created with \`pnpm new domain\` have one; see domains/orders/libs/contracts for the layout.`,
    );
  }
  const existing = listEvents(tree, domain);
  const file = `${eventsFolder(domain)}/${kebabCase(name)}${SCHEMA_SUFFIX}`;
  if (existing.has(name) || tree.exists(file)) {
    throw new Error(
      `The ${domain} domain already has the event ${name} (${existing.get(name) ?? file}). To change it, edit the schema (additive changes only once merged) and run \`pnpm nx run @${domain}/contracts:generate\`.`,
    );
  }
  const producer = producerOf(tree, domain, options.producer);
  const source = `${domain}.${producer}`;

  tree.write(file, `${JSON.stringify(schemaFor(name, source, options.description), null, 2)}\n`);
  const typescriptIndex = `${contracts}/src/index.ts`;
  exportFromTypeScript(tree, typescriptIndex, name, kebabCase(name));
  const names = domainNames(domain);
  const pythonInit = `${contracts}/python/src/${names.contractsModule}/__init__.py`;
  exportFromPython(tree, pythonInit, names.contractsModule, name, snakeCase(kebabCase(name)));

  return runSteps(
    tree,
    [
      {
        title: "Generating the TypeScript types and Python models",
        command: "node",
        args: [`${contracts}/scripts/generate.ts`],
      },
      ...formatSteps(writtenFiles(tree)),
    ],
    [
      `Describe the event in ${file}: its "description" and the properties of its detail. Do it before the first merge: after that, only additive changes pass \`pnpm check:contracts\`. Then run \`pnpm nx run @${domain}/contracts:generate\`.`,
      `Publish it from ${producer} with the generated constants (${constantCase(name)} in TypeScript, ${constantCase(name)}_SOURCE and ${constantCase(name)}_DETAIL_TYPE in Python), validating against ${camelCase(name)}Schema first, and \`PlatformBus.of(stack).grantPublish(fn)\` in its infra.`,
      `Subscribe to it with \`pnpm new project <domain> <name> --kind worker --lang ts|python --event ${domain}/${name}\`.`,
      ...CHECK_STEPS,
    ],
  );
}

/**
 * The publishing project, which becomes `x-launchway-source`. Without `--producer`, the domain's
 * only project; the publisher must be named when there are none or several.
 */
function producerOf(tree: Tree, domain: string, given: string | undefined): string {
  const projects = listFolders(tree, `domains/${domain}/projects`);
  if (given !== undefined && given !== "") {
    checkProjectName(given);
    if (!projects.includes(given)) {
      logger.warn(
        `Note: domains/${domain}/projects/${given} doesn't exist yet. The event's source is ${domain}.${given}; create that project to publish it.`,
      );
    }
    return given;
  }
  if (projects.length === 1) return projects[0] as string;
  throw new Error(
    `Which project publishes the event? Pass --producer <project>: the event's source is <domain>.<project> (${domain}.<project>). ${
      projects.length === 0
        ? `The ${domain} domain has no projects yet; name the one that will publish it.`
        : `Projects of ${domain}: ${projects.join(", ")}.`
    }`,
  );
}

/** A minimal event detail: a stable ID for idempotent consumers and when it happened. */
export function schemaFor(name: string, source: string, description?: string) {
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: name,
    description:
      description && description.trim() !== ""
        ? description.trim()
        : `The detail of ${name}, published by ${source}.`,
    "x-launchway-source": source,
    "x-launchway-detail-type": name,
    type: "object",
    required: ["id", "occurredAt"],
    properties: {
      id: {
        description: `Unique and stable ID of this ${name}; consumers use it to ignore duplicates.`,
        type: "string",
        minLength: 1,
      },
      occurredAt: {
        description: "When it happened (RFC 3339 date-time).",
        type: "string",
        format: "date-time",
      },
    },
  };
}

/** Adds the event's type, bus constant and schema to the package's index.ts. */
export function exportFromTypeScript(tree: Tree, file: string, name: string, base: string): void {
  const text = tree.read(file, "utf-8");
  if (text === null) {
    logger.warn(`${file} is missing; export ${name} from it by hand.`);
    return;
  }
  const line = `export { ${constantCase(name)}, type ${name}, ${camelCase(name)}Schema } from "./generated/${base}.ts";`;
  // The placeholder that keeps an event-less index a module goes with the first export.
  const lines = text.split("\n").filter((l) => l.trim() !== "export {};");
  while (lines.length > 0 && lines.at(-1) === "") lines.pop();
  tree.write(file, `${[...lines, line].join("\n")}\n`);
}

/** Imports the event's model and constants in the Python package and lists them in `__all__`. */
export function exportFromPython(
  tree: Tree,
  file: string,
  module: string,
  name: string,
  pythonModule: string,
): void {
  const text = tree.read(file, "utf-8");
  if (text === null) {
    logger.warn(`${file} is missing; export ${name} from it by hand.`);
    return;
  }
  const constant = constantCase(name);
  const added = [`${constant}_DETAIL_TYPE`, `${constant}_SOURCE`, name];
  const statement = `from ${module}.generated.${pythonModule} import ${added.join(", ")}`;
  const all = /^__all__(\s*:[^=\n]*)?\s*=\s*\[([^\]]*)\]/m.exec(text);
  if (all === null) {
    tree.write(file, `${text.trimEnd()}\n\n${statement}\n`);
    return;
  }
  const names = [...(all[2] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1] as string);
  const sorted = [...new Set([...names, ...added])].sort(isortOrder);
  const annotation = all[1]?.trim() ?? "";
  const allLine = `__all__${annotation} = [${sorted.map((n) => `"${n}"`).join(", ")}]`;
  const before = text.slice(0, all.index).trimEnd();
  const after = text.slice(all.index + all[0].length);
  // After the docstring alone, the imports start after a blank line.
  const gap = before.endsWith('"""') ? "\n\n" : "\n";
  tree.write(file, `${before}${gap}${statement}\n\n${allLine}${after}`);
}

/** Ruff's `__all__` order (RUF022): SCREAMING_CASE, then CamelCase, then the rest. */
function isortOrder(a: string, b: string): number {
  const rank = (s: string) => (s === s.toUpperCase() ? 0 : /^[A-Z]/.test(s) ? 1 : 2);
  return rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0);
}
