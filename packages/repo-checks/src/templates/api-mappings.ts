/** A synthesized template and its repository-relative path. */
export interface ParsedTemplate {
  readonly file: string;
  readonly template: unknown;
}

const MAPPING_TYPE = "AWS::ApiGatewayV2::ApiMapping";

interface Mapping {
  readonly where: string;
  readonly environment: string;
  readonly domain: string;
  readonly key: string;
}

/**
 * Returns one message per API base path that two API mappings claim on the same custom domain
 * in the same environment. Only one API can own a base path, so the second deployment would
 * fail, or one project would take another's path.
 *
 * The environment is the mapping's `Stage`: `ProjectApi` names the stage after the environment.
 * The domain is usually a reference to the SSM parameter `/platform/api/domain-name`, which
 * holds a different domain in each account; the parameter name is compared, per environment.
 */
export function findDuplicateApiMappings(templates: readonly ParsedTemplate[]): string[] {
  const byKey = new Map<string, Mapping[]>();
  for (const { file, template } of templates) {
    for (const mapping of apiMappings(file, template)) {
      const id = JSON.stringify([mapping.environment, mapping.domain, mapping.key]);
      byKey.set(id, [...(byKey.get(id) ?? []), mapping]);
    }
  }
  const problems: string[] = [];
  for (const mappings of byKey.values()) {
    const [first] = mappings;
    if (first === undefined || mappings.length < 2) continue;
    problems.push(
      `API base path "${first.key || "(root)"}" is mapped ${mappings.length} times on the API domain ${first.domain} in environment "${first.environment}": ${mappings.map((m) => m.where).join(", ")}. Only one API can own a base path. Fix: give each ProjectApi its own basePath ("<domain>" or "<domain>/<sub-path>", such as "orders/invoices"), then synthesize again with \`pnpm synth <project>\`.`,
    );
  }
  return problems;
}

function apiMappings(file: string, template: unknown): Mapping[] {
  const doc = template as { Resources?: unknown; Parameters?: unknown } | null;
  const resources = doc?.Resources;
  if (typeof resources !== "object" || resources === null) return [];
  const parameters = (
    typeof doc?.Parameters === "object" && doc.Parameters !== null ? doc.Parameters : {}
  ) as Record<string, { Type?: unknown; Default?: unknown } | null>;
  const found: Mapping[] = [];
  for (const [logicalId, resource] of Object.entries(resources)) {
    const r = resource as { Type?: unknown; Properties?: Record<string, unknown> } | null;
    if (r?.Type !== MAPPING_TYPE) continue;
    const props = r.Properties ?? {};
    found.push({
      where: `${file} (${logicalId})`,
      environment: typeof props.Stage === "string" ? props.Stage : JSON.stringify(props.Stage),
      domain: describeDomain(props.DomainName, parameters),
      key: mappingKey(props.ApiMappingKey),
    });
  }
  return found;
}

/** The base path without slashes; an absent key maps the domain's root. */
function mappingKey(value: unknown): string {
  if (value === undefined) return "";
  return typeof value === "string" ? value.replace(/^\/+|\/+$/g, "") : JSON.stringify(value);
}

/** `SSM parameter /platform/api/domain-name`, `api.example.com`, or the raw value. */
function describeDomain(
  value: unknown,
  parameters: Record<string, { Type?: unknown; Default?: unknown } | null>,
): string {
  if (typeof value === "string") return value;
  const ref = (value as { Ref?: unknown } | null)?.Ref;
  if (typeof ref === "string") {
    const parameter = parameters[ref];
    if (
      typeof parameter?.Type === "string" &&
      parameter.Type.startsWith("AWS::SSM::Parameter::Value") &&
      typeof parameter.Default === "string"
    ) {
      return `(SSM parameter ${parameter.Default})`;
    }
  }
  return JSON.stringify(value);
}
