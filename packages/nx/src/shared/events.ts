/**
 * Events in a domain's contracts (`domains/<domain>/libs/contracts/events/*.schema.json`) and
 * the names the contracts' generate script derives from them.
 */
import type { Tree } from "@nx/devkit";
import {
  camelCase,
  checkEventName,
  constantCase,
  type DomainNames,
  domainNames,
  kebabCase,
  snakeCase,
} from "./names.ts";
import { listDomains, requireDomain } from "./workspace.ts";

export const SCHEMA_SUFFIX = ".schema.json";

export function contractsFolder(domain: string): string {
  return `domains/${domain}/libs/contracts`;
}

export function eventsFolder(domain: string): string {
  return `${contractsFolder(domain)}/events`;
}

/** An event and every name the generated contracts give it. */
export interface EventRef extends DomainNames {
  /** `OrderCreated` */
  readonly name: string;
  /** `order-created`: the schema's file name without `.schema.json`. */
  readonly file: string;
  /** The schema's path from the repository root. */
  readonly schemaPath: string;
  /** `x-launchway-source`, such as `orders.orders-api`. */
  readonly source: string;
  /** `ORDER_CREATED`: the TypeScript constant; Python adds `_SOURCE` and `_DETAIL_TYPE`. */
  readonly constant: string;
  /** `orderCreated`: the schema constant is `orderCreatedSchema`. */
  readonly camel: string;
  /** `order_created`: the generated Python module. */
  readonly pythonModule: string;
  /** The schema itself. */
  readonly schema: Record<string, unknown>;
}

/** The events of a domain, by name (each schema's `title`). */
export function listEvents(tree: Tree, domain: string): Map<string, string> {
  const folder = eventsFolder(domain);
  const events = new Map<string, string>();
  if (!tree.exists(folder)) return events;
  for (const file of tree.children(folder).filter((f) => f.endsWith(SCHEMA_SUFFIX))) {
    const title = readSchema(tree, `${folder}/${file}`).title;
    events.set(typeof title === "string" ? title : file, `${folder}/${file}`);
  }
  return events;
}

/**
 * Finds an event as `EventName` (in `defaultDomain`) or `<domain>/EventName`, and fails with
 * what exists and how to create it.
 */
export function findEvent(tree: Tree, reference: string, defaultDomain: string): EventRef {
  const [domain, name] = reference.includes("/")
    ? (reference.split("/", 2) as [string, string])
    : [defaultDomain, reference];
  if (domain !== defaultDomain && !listDomains(tree).includes(domain)) requireDomain(tree, domain);
  checkEventName(name);
  const events = listEvents(tree, domain);
  const schemaPath = events.get(name);
  if (schemaPath === undefined) {
    const known = [...events.keys()].sort();
    throw new Error(
      `The ${domain} domain has no event ${name} (no ${eventsFolder(domain)}/${kebabCase(name)}${SCHEMA_SUFFIX} with that title). ${
        known.length > 0 ? `Its events: ${known.join(", ")}. ` : "It has no events yet. "
      }Create it first with \`pnpm new event ${domain} ${name} --producer <project>\`.`,
    );
  }
  const schema = readSchema(tree, schemaPath);
  const source = schema["x-launchway-source"];
  if (typeof source !== "string") {
    throw new Error(
      `${schemaPath} has no "x-launchway-source"; a subscription needs it to filter the event.`,
    );
  }
  const file = schemaPath.slice(schemaPath.lastIndexOf("/") + 1, -SCHEMA_SUFFIX.length);
  return {
    ...domainNames(domain),
    name,
    file,
    schemaPath,
    source,
    constant: constantCase(name),
    camel: camelCase(name),
    pythonModule: snakeCase(file),
    schema,
  };
}

function readSchema(tree: Tree, file: string): Record<string, unknown> {
  try {
    return JSON.parse(tree.read(file, "utf-8") ?? "{}") as Record<string, unknown>;
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${(error as Error).message}`);
  }
}

/**
 * A value that matches a JSON Schema, for tests: written once by the generator from the
 * schema as it is then. Returns `complete: false` when it met something it cannot satisfy
 * (patterns, references, combinators): the test then needs a hand-written example.
 */
export function exampleOf(schema: unknown): { value: unknown; complete: boolean } {
  let complete = true;
  const visit = (node: unknown, key: string): unknown => {
    if (typeof node !== "object" || node === null) return null;
    const s = node as Record<string, unknown>;
    if ("const" in s) return s.const;
    if (Array.isArray(s.enum) && s.enum.length > 0) return s.enum[0];
    if ("$ref" in s || "oneOf" in s || "anyOf" in s || "allOf" in s) complete = false;
    const type = Array.isArray(s.type) ? s.type[0] : s.type;
    switch (type) {
      case "object": {
        const properties = (s.properties ?? {}) as Record<string, unknown>;
        const required = Array.isArray(s.required) ? (s.required as string[]) : [];
        const result: Record<string, unknown> = {};
        for (const name of required) result[name] = visit(properties[name], name);
        return result;
      }
      case "array": {
        const min = typeof s.minItems === "number" ? s.minItems : 0;
        return Array.from({ length: min }, () => visit(s.items, key));
      }
      case "string": {
        if (s.format === "date-time") return "2026-12-01T10:00:00Z";
        if (s.format === "date") return "2026-12-01";
        if (s.format === "email") return "someone@example.com";
        if (s.format === "uuid") return "6a7e8feb-b491-4cf7-a9f1-bf3703467718";
        if (s.format !== undefined) complete = false;
        if (typeof s.pattern === "string") {
          const sample = matchOf(s.pattern);
          if (sample !== undefined) return sample;
          complete = false;
        }
        const value = `${key}-1`;
        const min = typeof s.minLength === "number" ? s.minLength : 0;
        const max = typeof s.maxLength === "number" ? s.maxLength : Number.POSITIVE_INFINITY;
        return value.padEnd(min, "x").slice(0, max);
      }
      case "integer":
      case "number":
        return typeof s.minimum === "number" ? Math.max(s.minimum, 1) : 1;
      case "boolean":
        return true;
      case "null":
        return null;
      default:
        complete = false;
        return null;
    }
  };
  const value = visit(schema, "value");
  return { value, complete };
}

/**
 * A string matching a simple regular expression: anchors, literal characters, `\\d`, `\\w`,
 * character classes and quantifiers (`{n}`, `{n,m}`, `+`, `*`, `?`). Undefined for anything else.
 */
export function matchOf(pattern: string): string | undefined {
  const token = /\\d|\\w|\\.|\[(\^?)((?:\\.|[^\]])+)\]|[^\\[\](){}|+*?^$.]/y;
  const quantifier = /\{(\d+)(?:,(\d*))?\}|[+*?]/y;
  let body = pattern;
  if (body.startsWith("^")) body = body.slice(1);
  if (body.endsWith("$") && !body.endsWith("\\$")) body = body.slice(0, -1);
  let result = "";
  let index = 0;
  while (index < body.length) {
    token.lastIndex = index;
    const match = token.exec(body);
    if (match === null || match[1] === "^") return undefined;
    index = token.lastIndex;
    const [text] = match;
    const char =
      text === "\\d"
        ? "1"
        : text === "\\w"
          ? "a"
          : match[2] !== undefined
            ? match[2].replace(/^\\/, "").charAt(0)
            : text.startsWith("\\")
              ? text.charAt(1)
              : text;
    quantifier.lastIndex = index;
    const q = quantifier.exec(body);
    let count = 1;
    if (q !== null) {
      index = quantifier.lastIndex;
      count = q[0] === "*" || q[0] === "?" ? 0 : q[0] === "+" ? 1 : Number(q[1]);
    }
    result += char.repeat(count);
  }
  try {
    return new RegExp(pattern, "u").test(result) ? result : undefined;
  } catch {
    return undefined;
  }
}
