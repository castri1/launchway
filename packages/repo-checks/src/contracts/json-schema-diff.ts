/**
 * Compares two versions of an event's JSON Schema from the consumers' side: consumers read
 * events, so a change breaks them when an event valid under the new schema can carry
 * something the old schema promised it would not.
 *
 * Covers the subset event contracts use: type, properties, required, items (one schema for
 * every item), enum, nested objects, and `$ref` to a place in the same file (`#/...`).
 * Other keywords that constrain values (format, pattern, minimum, maxLength, const, default,
 * tuple-form items…) are not compared: if one changes, a warning asks for a review by hand.
 */

export type Severity = "breaking" | "warning";

export interface SchemaChange {
  severity: Severity;
  /** JSON Pointer to the place in the schema, such as `/properties/order/properties/total`. */
  pointer: string;
  /** The event field, such as `order.total` or `order.lines[].sku`; empty for the event itself. */
  field: string;
  /** What changed, in plain words. */
  message: string;
  kind:
    | "property-removed"
    | "type-changed"
    | "became-optional"
    | "enum-widened"
    | "not-compared"
    | "external-ref";
}

type Schema = Record<string, unknown>;

/** Keywords outside the supported subset. They are compared only for equality. */
export const NOT_COMPARED = [
  // composition and conditionals
  "allOf",
  "anyOf",
  "oneOf",
  "not",
  "if",
  "then",
  "else",
  // objects and arrays beyond properties/items
  "patternProperties",
  "additionalProperties",
  "dependentSchemas",
  "dependentRequired",
  "propertyNames",
  "minProperties",
  "maxProperties",
  "prefixItems",
  "additionalItems",
  "contains",
  "minItems",
  "maxItems",
  "uniqueItems",
  // values
  "const",
  "default",
  "format",
  "pattern",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
] as const;

function isObject(value: unknown): value is Schema {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asSchema(value: unknown): Schema {
  // `true` and a missing schema both accept anything; `false` accepts nothing.
  if (isObject(value)) return value;
  return value === false ? { not: {} } : {};
}

function types(schema: Schema): string[] | undefined {
  const { type } = schema;
  if (typeof type === "string") return [type];
  if (Array.isArray(type)) return type.filter((t): t is string => typeof t === "string");
  return undefined;
}

function describeTypes(list: string[] | undefined): string {
  return list === undefined ? "any type" : list.join(" or ");
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function escapePointer(segment: string): string {
  return segment.replace(/~/g, "~0").replace(/\//g, "~1");
}

function resolvePointer(root: unknown, pointer: string): unknown {
  let node: unknown = root;
  for (const raw of pointer.split("/").slice(1)) {
    const key = decodeURIComponent(raw).replace(/~1/g, "/").replace(/~0/g, "~");
    if (Array.isArray(node)) node = node[Number(key)];
    else if (isObject(node)) node = node[key];
    else return undefined;
  }
  return node;
}

interface Resolved {
  schema: Schema;
  /** `$ref`s followed to get here, to stop on cycles. */
  refs: string[];
  external?: string;
}

/** Follows `$ref`s that point into the same document. */
function resolve(node: unknown, root: unknown): Resolved {
  const refs: string[] = [];
  let schema = asSchema(node);
  while (typeof schema.$ref === "string") {
    const ref = schema.$ref;
    if (!ref.startsWith("#")) return { schema, refs, external: ref };
    if (refs.includes(ref)) break;
    refs.push(ref);
    schema = asSchema(resolvePointer(root, ref.slice(1)));
  }
  return { schema, refs };
}

function join(field: string, name: string): string {
  return field === "" ? name : `${field}.${name}`;
}

function label(field: string): string {
  return field === "" ? "the event" : `"${field}"`;
}

/** True if `next` allows a type that `previous` did not. */
function widensType(previous: string[] | undefined, next: string[] | undefined): boolean {
  if (previous === undefined) return false;
  if (next === undefined) return true;
  return next.some(
    (type) => !(previous.includes(type) || (type === "integer" && previous.includes("number"))),
  );
}

export function diffEventSchema(base: unknown, revision: unknown): SchemaChange[] {
  const changes: SchemaChange[] = [];
  const visited = new Set<string>();

  function walk(baseNode: unknown, revNode: unknown, pointer: string, field: string): void {
    const b = resolve(baseNode, base);
    const r = resolve(revNode, revision);
    for (const external of [b.external, r.external]) {
      if (external !== undefined) {
        changes.push({
          severity: "warning",
          kind: "external-ref",
          pointer: pointer || "/",
          field,
          message: `${label(field)} uses $ref "${external}" to another file, which this check does not follow; review that file's changes by hand`,
        });
        return;
      }
    }
    // Stop on recursive schemas once both sides are back at a place already compared.
    if (b.refs.length > 0 || r.refs.length > 0) {
      const key = `${b.refs.join(">")}|${r.refs.join(">")}`;
      if (visited.has(key)) return;
      visited.add(key);
    }
    const bs = b.schema;
    const rs = r.schema;

    const baseTypes = types(bs);
    const revTypes = types(rs);
    if (widensType(baseTypes, revTypes)) {
      changes.push({
        severity: "breaking",
        kind: "type-changed",
        pointer: pointer || "/",
        field,
        message: `the type of ${label(field)} changed from ${describeTypes(baseTypes)} to ${describeTypes(revTypes)}`,
      });
      return; // Its contents are a different shape now; one message is enough.
    }

    if (Array.isArray(bs.enum)) {
      const baseValues = bs.enum.map((v) => JSON.stringify(v));
      if (!Array.isArray(rs.enum)) {
        changes.push({
          severity: "warning",
          kind: "enum-widened",
          pointer: `${pointer}/enum`,
          field,
          message: `${label(field)} is no longer limited to the values ${baseValues.join(", ")}`,
        });
      } else {
        const added = rs.enum.map((v) => JSON.stringify(v)).filter((v) => !baseValues.includes(v));
        if (added.length > 0) {
          changes.push({
            severity: "warning",
            kind: "enum-widened",
            pointer: `${pointer}/enum`,
            field,
            message: `${label(field)} has new enum value(s) ${added.join(", ")}`,
          });
        }
      }
    }

    for (const keyword of NOT_COMPARED) {
      if (JSON.stringify(bs[keyword]) !== JSON.stringify(rs[keyword])) {
        changes.push({
          severity: "warning",
          kind: "not-compared",
          pointer: `${pointer}/${keyword}`,
          field,
          message: `"${keyword}" changed in ${label(field)}; this check does not compare "${keyword}", so review the change by hand`,
        });
      }
    }

    const baseProps = isObject(bs.properties) ? bs.properties : {};
    const revProps = isObject(rs.properties) ? rs.properties : {};
    const revRequired = stringList(rs.required);
    for (const name of stringList(bs.required)) {
      if (name in revProps && !revRequired.includes(name)) {
        changes.push({
          severity: "breaking",
          kind: "became-optional",
          pointer: `${pointer}/required`,
          field: join(field, name),
          message: `${label(join(field, name))} was required and is now optional`,
        });
      }
    }
    for (const [name, baseProp] of Object.entries(baseProps)) {
      const propPointer = `${pointer}/properties/${escapePointer(name)}`;
      const propField = join(field, name);
      if (!(name in revProps)) {
        changes.push({
          severity: "breaking",
          kind: "property-removed",
          pointer: propPointer,
          field: propField,
          message: `${label(propField)} was removed (or renamed)`,
        });
        continue;
      }
      walk(baseProp, revProps[name], propPointer, propField);
    }

    if (Array.isArray(bs.items) || Array.isArray(rs.items)) {
      // Tuple form: one schema per position. Not compared beyond equality.
      if (JSON.stringify(bs.items) !== JSON.stringify(rs.items)) {
        changes.push({
          severity: "warning",
          kind: "not-compared",
          pointer: `${pointer}/items`,
          field,
          message: `"items" (tuple form) changed in ${label(field)}; this check does not compare tuple-form "items", so review the change by hand`,
        });
      }
    } else if (bs.items !== undefined || rs.items !== undefined) {
      walk(bs.items, rs.items, `${pointer}/items`, `${field}[]`);
    }
  }

  walk(base, revision, "", "");
  return changes;
}
