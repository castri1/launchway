// Reads the facts of one synthesized stack: its CloudFormation template and the metadata file
// CDK writes next to it (construct paths, and the suppressions recorded by suppress()).
import { existsSync } from "node:fs";
import path from "node:path";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

interface Resource {
  readonly Type: string;
  readonly Properties?: JsonObject;
}

export interface Template {
  readonly Resources?: Record<string, Resource>;
  /** SSM parameters CDK adds for values read at deployment, with their names as `Default`. */
  readonly Parameters?: Record<string, { readonly Type?: string; readonly Default?: Json }>;
}

/** `<stack>.metadata.json`: construct path → metadata entries. */
export type StackMetadata = Record<
  string,
  { readonly type: string; readonly data?: Json; readonly trace?: string[] }[]
>;

export interface StackFacts {
  readonly functions: FunctionFact[];
  readonly restApis: RestApiFact[];
  readonly routes: RouteFact[];
  readonly stores: StoreFact[];
  readonly subscriptions: SubscriptionFact[];
  readonly alarms: AlarmFact[];
  readonly suppressions: SuppressionFact[];
  readonly featureFlags: FeatureFlagsFact[];
}

export interface FunctionFact {
  readonly id: string;
  readonly description: string | null;
  readonly handler: string | null;
  readonly runtime: string | null;
  readonly architecture: string | null;
  readonly memoryMb: number | null;
  readonly timeoutSeconds: number | null;
  readonly inVpc: boolean;
  readonly triggers: string[];
  readonly publishesAs: string | null;
  readonly environmentVariables: string[];
  /**
   * The domain whose feature flags it may read (`appconfig:GetLatestConfiguration` on
   * `/domains/<domain>/flags/…`, granted by `DomainFlagsReference.grantRead()`), `?` if the
   * domain can't be told, or null.
   */
  readonly readsFlagsOf: string | null;
}

export interface RestApiFact {
  readonly id: string;
  /** Base path from an API mapping on a custom domain, if the template has one. */
  readonly mappedBasePath: string | null;
}

export interface RouteFact {
  readonly restApi: string;
  readonly method: string;
  readonly relativePath: string;
  readonly auth: string | null;
  readonly handler: string | null;
  readonly bodyValidated: boolean;
}

export interface StoreFact {
  readonly id: string;
  readonly type: string;
  readonly keys?: string[];
  readonly deadLetterFor?: string[];
  readonly accessedBy: { by: string; access: "read" | "write" | "read-write" }[];
  readonly deletionProtection: boolean;
  readonly pointInTimeRecovery: boolean;
}

export interface SubscriptionFact {
  readonly id: string;
  readonly name: string;
  readonly events: { source: string; detailType: string | null }[];
  readonly target: string | null;
  readonly deadLetterQueue: string | null;
  readonly maxRetryAttempts: number | null;
  /** Problems reading the filter, such as patterns that are not plain lists of strings. */
  readonly problems: string[];
}

export interface AlarmFact {
  readonly id: string;
  readonly metric: string;
  readonly resource: string | null;
}

/** A feature-flags configuration profile (`AWS.AppConfig.FeatureFlags`) and its hosted content. */
export interface FeatureFlagsFact {
  readonly id: string;
  readonly name: string | null;
  readonly flags: { name: string; description: string | null; enabled: boolean }[];
  /** Problems reading the content, such as content that is not a literal JSON string. */
  readonly problems: string[];
}

export interface SuppressionFact {
  readonly rule: string;
  readonly resource: string;
  readonly reason: string;
  readonly declaredAt: string | null;
  readonly calledFrom: string | null;
}

/** Resource types listed as data stores, with a short name for each. */
const STORE_TYPES: Record<string, string> = {
  "AWS::DynamoDB::Table": "dynamodb-table",
  "AWS::SQS::Queue": "sqs-queue",
  "AWS::S3::Bucket": "s3-bucket",
  "AWS::SNS::Topic": "sns-topic",
  "AWS::RDS::DBCluster": "rds-cluster",
  "AWS::RDS::DBInstance": "rds-instance",
};

/** The AppConfig configuration profile type that DomainFlags creates. */
const FEATURE_FLAGS_TYPE = "AWS.AppConfig.FeatureFlags";
/** The variable `DomainFlagsReference.grantRead()` sets on a Lambda function. */
const FLAGS_APPLICATION_VARIABLE = "LAUNCHWAY_FLAGS_APPLICATION";
/** SSM parameters with a domain's flag IDs: `/domains/<domain>/flags/application-id` and so on. */
const FLAGS_PARAMETER = /^\/domains\/([^/]+)\/flags\//;
const FLAGS_READ_ACTION = /^appconfig:(GetLatestConfiguration|StartConfigurationSession|\*)$/;

const STACK_TRACE_FRAME = /\(?(?:file:\/\/)?(\/[^():]+):(\d+)(?::\d+)?\)?\s*$/;

export interface ExtractOptions {
  readonly stackName: string;
  /** Absolute repository root, to make file paths in suppression traces relative. */
  readonly repoRoot: string;
  /** Repository-relative project folder, to find the project's own frame in traces. */
  readonly projectFolder: string;
}

/** Everything the catalog needs from one stack. */
export function extractStack(
  template: Template,
  metadata: StackMetadata,
  options: ExtractOptions,
): StackFacts {
  const resources = template.Resources ?? {};
  const ids = constructIds(metadata, options.stackName);
  const idOf = (logicalId: string): string => ids.get(logicalId) ?? logicalId;
  const ofType = (type: string) =>
    Object.entries(resources)
      .filter(([, resource]) => resource.Type === type)
      .sort(([a], [b]) => a.localeCompare(b));

  // Roles → who uses them: a Lambda function, or an EventBridge subscription that delivers.
  const roleUsers = new Map<string, string>();
  for (const [logicalId, resource] of ofType("AWS::Lambda::Function")) {
    const role = referencedId(resource.Properties?.Role);
    if (role) roleUsers.set(role, idOf(logicalId));
  }
  for (const [logicalId, resource] of ofType("AWS::EventsV2::Subscriber")) {
    const invoke = asObject(resource.Properties?.InvokeConfiguration);
    const role = referencedId(invoke?.RoleArn);
    if (role) roleUsers.set(role, `${idOf(logicalId)} (delivery)`);
  }

  // IAM statements, attached to whoever uses each role.
  const statements: { user: string; actions: string[]; resources: string[]; raw: Json[] }[] = [];
  for (const [, policy] of ofType("AWS::IAM::Policy")) {
    const roles = asArray(policy.Properties?.Roles)
      .map(referencedId)
      .filter((id): id is string => id !== null);
    const document = asObject(policy.Properties?.PolicyDocument);
    for (const statement of asArray(document?.Statement)) {
      const s = asObject(statement);
      if (s?.Effect !== "Allow") continue;
      const actions = toList(s.Action).filter((a): a is string => typeof a === "string");
      const raw = toList(s.Resource);
      const targets = raw.map(referencedId).filter((id): id is string => id !== null);
      for (const role of roles) {
        const user = roleUsers.get(role);
        if (user) statements.push({ user, actions, resources: targets, raw });
      }
    }
  }

  // REST APIs and their routes.
  const restApis: RestApiFact[] = [];
  const mappings = new Map<string, string>();
  for (const [, mapping] of ofType("AWS::ApiGatewayV2::ApiMapping")) {
    const api = referencedId(mapping.Properties?.ApiId);
    const key = mapping.Properties?.ApiMappingKey;
    if (api && typeof key === "string") mappings.set(api, key);
  }
  for (const [, mapping] of ofType("AWS::ApiGateway::BasePathMapping")) {
    const api = referencedId(mapping.Properties?.RestApiId);
    const key = mapping.Properties?.BasePath;
    if (api && typeof key === "string") mappings.set(api, key);
  }
  for (const [logicalId] of ofType("AWS::ApiGateway::RestApi")) {
    restApis.push({ id: idOf(logicalId), mappedBasePath: mappings.get(logicalId) ?? null });
  }

  const resourcePath = (ref: Json | undefined, seen = 0): string => {
    // The root resource is `Fn::GetAtt: [RestApi, RootResourceId]`; others are `Ref`s.
    const getAtt = asObject(ref)?.["Fn::GetAtt"];
    if (Array.isArray(getAtt) && getAtt[1] === "RootResourceId") return "";
    const id = referencedId(ref);
    const resource = id ? resources[id] : undefined;
    if (resource?.Type !== "AWS::ApiGateway::Resource" || seen > 50) return "/?";
    const part = resource.Properties?.PathPart;
    return `${resourcePath(resource.Properties?.ParentId, seen + 1)}/${typeof part === "string" ? part : "?"}`;
  };

  const routes: RouteFact[] = [];
  const triggers = new Map<string, string[]>();
  const addTrigger = (fn: string, trigger: string) =>
    triggers.set(fn, [...(triggers.get(fn) ?? []), trigger]);
  for (const [, method] of ofType("AWS::ApiGateway::Method")) {
    const props = method.Properties ?? {};
    const integration = asObject(props.Integration);
    const httpMethod = typeof props.HttpMethod === "string" ? props.HttpMethod : "?";
    // CORS preflight: a MOCK integration that only answers OPTIONS.
    if (httpMethod === "OPTIONS" && integration?.Type === "MOCK") continue;
    const relativePath = resourcePath(props.ResourceId) || "/";
    const fnLogicalId = findGetAtt(integration?.Uri, "Arn", "AWS::Lambda::Function", resources);
    const handler = fnLogicalId ? idOf(fnLogicalId) : null;
    const restApi = referencedId(props.RestApiId);
    routes.push({
      restApi: restApi ? idOf(restApi) : "?",
      method: httpMethod,
      relativePath,
      auth: typeof props.AuthorizationType === "string" ? props.AuthorizationType : "NONE",
      handler,
      bodyValidated: asObject(props.RequestModels) !== null,
    });
    if (handler) addTrigger(handler, `${httpMethod} ${relativePath} (api ${idOf(restApi ?? "?")})`);
  }

  for (const [, mapping] of ofType("AWS::Lambda::EventSourceMapping")) {
    const fn = referencedId(mapping.Properties?.FunctionName);
    const source = referencedId(mapping.Properties?.EventSourceArn);
    if (fn && source) {
      const kind = STORE_TYPES[resources[source]?.Type ?? ""] ?? "source";
      addTrigger(idOf(fn), `${kind} ${idOf(source)}`);
    }
  }

  // Subscriptions on the shared bus (AWS::EventsV2::Subscriber).
  const subscriptions: SubscriptionFact[] = [];
  const deadLetterFor = new Map<string, string[]>();
  const addDeadLetter = (queue: string, of: string) =>
    deadLetterFor.set(queue, [...(deadLetterFor.get(queue) ?? []), of]);
  for (const [logicalId, subscriber] of ofType("AWS::EventsV2::Subscriber")) {
    const props = subscriber.Properties ?? {};
    const id = idOf(logicalId);
    const { events, problems } = readFilters(props.FilterConfiguration);
    const target = referencedId(asObject(props.InvokeConfiguration)?.TargetArn);
    const dlq = referencedId(asObject(props.OnFailureConfiguration)?.Arn);
    const retries = asObject(props.RetryPolicy)?.MaxRetryAttempts;
    const name = typeof props.Name === "string" ? props.Name : id;
    if (target && resources[target]?.Type === "AWS::Lambda::Function") {
      addTrigger(idOf(target), `subscription ${name}`);
    }
    if (dlq) addDeadLetter(dlq, `subscription ${name}`);
    subscriptions.push({
      id,
      name,
      events,
      target: target ? idOf(target) : null,
      deadLetterQueue: dlq ? idOf(dlq) : null,
      maxRetryAttempts: typeof retries === "number" ? retries : null,
      problems,
    });
  }
  for (const [logicalId, queue] of ofType("AWS::SQS::Queue")) {
    const redrive = asObject(queue.Properties?.RedrivePolicy);
    const dlq = referencedId(redrive?.deadLetterTargetArn);
    if (dlq) addDeadLetter(dlq, `queue ${idOf(logicalId)}`);
  }

  // Which domain's flags a parameter reference names: `/domains/<domain>/flags/…`.
  const parameters = template.Parameters ?? {};
  const flagsDomainIn = (value: Json | undefined): string | null => {
    const refs: string[] = [];
    collectRefs(value, refs);
    for (const ref of refs) {
      const name = parameters[ref]?.Default;
      const match = typeof name === "string" ? FLAGS_PARAMETER.exec(name) : null;
      if (match?.[1]) return match[1];
    }
    return null;
  };

  // Lambda functions.
  const functions: FunctionFact[] = ofType("AWS::Lambda::Function").map(([logicalId, fn]) => {
    const props = fn.Properties ?? {};
    const id = idOf(logicalId);
    const variables = asObject(asObject(props.Environment)?.Variables) ?? {};
    const canPublish = statements.some(
      (s) => s.user === id && s.actions.some((a) => a === "events:PutEvents" || a === "events:*"),
    );
    const source = variables.EVENT_SOURCE;
    const flagStatements = statements.filter(
      (s) => s.user === id && s.actions.some((a) => FLAGS_READ_ACTION.test(a)),
    );
    // AppConfig access counts as reading flags when it names a domain's flags parameters or
    // comes with the variable grantRead() sets; other AppConfig use is not a flag read.
    const readsFlagsOf =
      flagStatements.length === 0
        ? null
        : (flagStatements.map((s) => flagsDomainIn(s.raw)).find((d) => d !== null) ??
          flagsDomainIn(variables[FLAGS_APPLICATION_VARIABLE]) ??
          (FLAGS_APPLICATION_VARIABLE in variables ? "?" : null));
    return {
      id,
      description: typeof props.Description === "string" ? props.Description : null,
      handler: typeof props.Handler === "string" ? props.Handler : null,
      runtime: typeof props.Runtime === "string" ? props.Runtime : null,
      architecture: (asArray(props.Architectures)[0] as string | undefined) ?? "x86_64",
      memoryMb: typeof props.MemorySize === "number" ? props.MemorySize : null,
      timeoutSeconds: typeof props.Timeout === "number" ? props.Timeout : null,
      inVpc: asObject(props.VpcConfig) !== null,
      triggers: [...(triggers.get(id) ?? [])].sort(),
      publishesAs: canPublish ? (typeof source === "string" ? source : "?") : null,
      environmentVariables: Object.keys(variables).sort(),
      readsFlagsOf,
    };
  });

  // Data stores and who may read or write them.
  const stores: StoreFact[] = [];
  for (const [logicalId, resource] of Object.entries(resources).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const type = STORE_TYPES[resource.Type];
    if (!type) continue;
    const props = resource.Properties ?? {};
    const access = new Map<string, Set<"read" | "write">>();
    for (const statement of statements) {
      if (!statement.resources.includes(logicalId)) continue;
      const kinds = access.get(statement.user) ?? new Set();
      for (const action of statement.actions) {
        for (const kind of accessKinds(action)) kinds.add(kind);
      }
      if (kinds.size > 0) access.set(statement.user, kinds);
    }
    const keys = type === "dynamodb-table" ? tableKeys(props) : undefined;
    const dlqOf = deadLetterFor.get(logicalId);
    stores.push({
      id: idOf(logicalId),
      type,
      ...(keys ? { keys } : {}),
      ...(dlqOf ? { deadLetterFor: [...dlqOf].sort() } : {}),
      accessedBy: [...access.entries()]
        .map(([by, kinds]): StoreFact["accessedBy"][number] => ({
          by,
          access: kinds.size === 2 ? "read-write" : kinds.has("read") ? "read" : "write",
        }))
        .sort((a, b) => a.by.localeCompare(b.by)),
      deletionProtection: props.DeletionProtectionEnabled === true,
      pointInTimeRecovery:
        asObject(props.PointInTimeRecoverySpecification)?.PointInTimeRecoveryEnabled === true,
    } satisfies StoreFact);
  }

  // Alarms, with the resource they watch when a dimension points at one.
  const alarms: AlarmFact[] = ofType("AWS::CloudWatch::Alarm").map(([logicalId, alarm]) => {
    const props = alarm.Properties ?? {};
    const watched = asArray(props.Dimensions)
      .map((d) => referencedId(asObject(d)?.Value))
      .find((id): id is string => id !== null);
    return {
      id: idOf(logicalId),
      metric: `${String(props.Namespace ?? "?")} ${String(props.MetricName ?? "?")}`,
      resource: watched ? idOf(watched) : null,
    };
  });

  // Feature-flags profiles (DomainFlags) and the flags of their hosted configuration.
  const featureFlags: FeatureFlagsFact[] = ofType("AWS::AppConfig::ConfigurationProfile")
    .filter(([, profile]) => profile.Properties?.Type === FEATURE_FLAGS_TYPE)
    .map(([logicalId, profile]) => {
      const problems: string[] = [];
      const versions = ofType("AWS::AppConfig::HostedConfigurationVersion").filter(
        ([, version]) => referencedId(version.Properties?.ConfigurationProfileId) === logicalId,
      );
      if (versions.length !== 1) {
        problems.push(`${versions.length} hosted configuration versions; expected one`);
      }
      const content = versions[0]?.[1].Properties?.Content;
      let flags: FeatureFlagsFact["flags"] = [];
      if (typeof content !== "string") {
        if (versions.length > 0) problems.push("hosted content is not a literal JSON string");
      } else {
        try {
          flags = readFeatureFlags(JSON.parse(content) as Json);
        } catch {
          problems.push("hosted content is not JSON");
        }
      }
      return {
        id: idOf(logicalId),
        name: typeof profile.Properties?.Name === "string" ? profile.Properties.Name : null,
        flags,
        problems,
      };
    });

  return {
    functions,
    restApis,
    routes,
    stores,
    subscriptions,
    alarms,
    suppressions: readSuppressions(metadata, options),
    featureFlags,
  };
}

/** The flags of an `AWS.AppConfig.FeatureFlags` document, sorted by name. */
function readFeatureFlags(document: Json): FeatureFlagsFact["flags"] {
  const definitions = asObject(asObject(document)?.flags) ?? {};
  const values = asObject(asObject(document)?.values) ?? {};
  return Object.entries(definitions)
    .map(([name, definition]) => {
      const description = asObject(definition)?.description;
      return {
        name,
        description: typeof description === "string" ? description : null,
        enabled: asObject(values[name])?.enabled === true,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Every `Ref` target anywhere in a value. */
function collectRefs(value: Json | undefined, out: string[]): void {
  if (Array.isArray(value)) {
    for (const item of value) collectRefs(item, out);
    return;
  }
  const object = asObject(value);
  if (!object) return;
  if (typeof object.Ref === "string") out.push(object.Ref);
  for (const child of Object.values(object)) collectRefs(child, out);
}

/** Logical ID → construct path inside the stack, such as `Worker/Queue`. */
function constructIds(metadata: StackMetadata, stackName: string): Map<string, string> {
  const ids = new Map<string, string>();
  for (const [constructPath, entries] of Object.entries(metadata)) {
    for (const entry of entries) {
      if (entry.type === "aws:cdk:logicalId" && typeof entry.data === "string") {
        ids.set(entry.data, shortPath(constructPath, stackName));
      }
    }
  }
  return ids;
}

function shortPath(constructPath: string, stackName: string): string {
  return (
    constructPath
      .replace(new RegExp(`^/${escapeRegExp(stackName)}/?`), "")
      .replace(/\/(Resource|Default)$/, "") || "(stack)"
  );
}

/**
 * The entry `suppress()` of `@launchway/cdk-patterns` writes next to each acknowledgement
 * (`SUPPRESSION_SITE_METADATA` there): `{ rule, frames }`, its call stack as absolute
 * `file:line` locations, the caller first.
 */
const SUPPRESSION_SITE = "launchway:suppression-site";
/** In CDK's trace, the line before the caller of suppress(): `at suppress (…)`, or the line that
 * folds the frames inside `node_modules` when suppress() is the last of them:
 * `...Validations.acknowledge, suppress in .pnpm...` or `...suppress in @launchway/cdk-patterns...`. */
const SUPPRESS_FRAME = /\bat suppress\b|\bsuppress in [^,]+\.\.\.$/;

/** Findings accepted with suppress(): CDK records them as `aws:cdk:acknowledged-rules`. */
function readSuppressions(metadata: StackMetadata, options: ExtractOptions): SuppressionFact[] {
  const found: SuppressionFact[] = [];
  for (const [constructPath, entries] of Object.entries(metadata)) {
    const sites = entries
      .filter((entry) => entry.type === SUPPRESSION_SITE)
      .map((entry) => asObject(entry.data) ?? {})
      .map((data) => ({
        rule: typeof data.rule === "string" ? data.rule : "",
        frames: asArray(data.frames).filter((frame): frame is string => typeof frame === "string"),
      }));
    for (const entry of entries) {
      if (entry.type !== "aws:cdk:acknowledged-rules") continue;
      const data = asObject(entry.data) ?? {};
      for (const [key, reason] of Object.entries(data)) {
        const rule = key.replace(/^annotation::/i, "");
        // Each suppress() call writes one site per rule, in the order of its acknowledgements.
        const siteIndex = sites.findIndex((site) => site.rule === rule);
        const site = siteIndex >= 0 ? sites.splice(siteIndex, 1)[0] : undefined;
        const { declaredAt, frames } = site
          ? {
              declaredAt: site.frames[0]
                ? declarationLocation(site.frames[0], options.repoRoot)
                : null,
              frames: site.frames,
            }
          : tracedLocation(entry.trace ?? [], options);
        const own =
          frames
            .map((frame) => frameLocation(frame, options.repoRoot))
            .find((frame) => frame?.startsWith(`${options.projectFolder}/`)) ?? null;
        found.push({
          rule,
          resource: shortPath(constructPath, options.stackName),
          reason: typeof reason === "string" ? reason : JSON.stringify(reason),
          declaredAt,
          calledFrom: own !== null && own !== declaredAt ? own : null,
        });
      }
    }
  }
  return found.sort((a, b) => `${a.resource} ${a.rule}`.localeCompare(`${b.resource} ${b.rule}`));
}

/**
 * Where a suppression is declared, from CDK's trace of the acknowledgement: for templates
 * synthesized with a `@launchway/cdk-patterns` that recorded no call site. The frame after
 * suppress() is its caller.
 */
function tracedLocation(
  trace: readonly string[],
  options: ExtractOptions,
): { declaredAt: string | null; frames: readonly string[] } {
  const suppressIndex = trace.findIndex((line) => SUPPRESS_FRAME.test(line.trim()));
  const callerLine = suppressIndex >= 0 ? trace[suppressIndex + 1] : undefined;
  return {
    declaredAt: callerLine ? declarationLocation(callerLine, options.repoRoot) : null,
    frames: trace,
  };
}

/**
 * A frame as the catalog shows where a suppression is declared: a file of the repository
 * (`frameLocation()`), or a file of an installed package, from the package's name:
 * `/…/node_modules/.pnpm/…/node_modules/@launchway/cdk-patterns/dist/api.js:12` →
 * `@launchway/cdk-patterns/dist/api.js`. Neither depends on the machine or the package's version.
 */
export function declarationLocation(frame: string, repoRoot: string): string | null {
  const inRepository = frameLocation(frame, repoRoot);
  if (inRepository !== null) return inRepository;
  const file = STACK_TRACE_FRAME.exec(frame.trim())?.[1];
  if (!file) return null;
  const parts = file.split(/[\\/]/);
  const last = parts.lastIndexOf("node_modules");
  if (last < 0) return null;
  const rest = parts.slice(last + 1);
  const nameLength = rest[0]?.startsWith("@") ? 2 : 1;
  return rest.length > nameLength ? rest.join("/") : null;
}

/**
 * `at fn (file:///repo/x.ts:12:5)` → `x.ts`, relative to the repository. Only the file: a line
 * number would make the catalog stale whenever an unrelated edit shifts lines.
 *
 * The trace may come from another checkout of the repository: Nx restores a cached `cdk.out`
 * synthesized in another folder (the main working tree, or a git worktree of a coding agent), and
 * CDK recorded that folder's absolute paths. Such a path is outside `repoRoot`, or inside it but
 * in a nested checkout (a worktree under `.claude/worktrees/`). It is matched to this checkout by
 * its longest ending that is a file here: `/elsewhere/domains/x/infra/src/stack.ts` →
 * `domains/x/infra/src/stack.ts`. A file that is not here gives `null`, as a dependency does.
 */
export function frameLocation(line: string, repoRoot: string): string | null {
  const match = STACK_TRACE_FRAME.exec(line.trim());
  if (!match?.[1]) return null;
  const file = match[1];
  if (file.split(/[\\/]/).includes("node_modules")) return null;
  const relative = path.relative(repoRoot, file).split(path.sep).join("/");
  if (
    !relative.startsWith("../") &&
    !path.isAbsolute(relative) &&
    !inNestedCheckout(repoRoot, relative)
  ) {
    return relative;
  }
  const parts = file.split(/[\\/]/).filter((part) => part !== "");
  for (let start = 1; start < parts.length; start++) {
    const candidate = parts.slice(start).join("/");
    if (existsSync(path.join(repoRoot, candidate)) && !inNestedCheckout(repoRoot, candidate)) {
      return candidate;
    }
  }
  return null;
}

/** Whether a repository-relative path goes through a folder that is its own git checkout. */
function inNestedCheckout(repoRoot: string, relative: string): boolean {
  const folders = relative.split("/").slice(0, -1);
  return folders.some((_, i) =>
    existsSync(path.join(repoRoot, ...folders.slice(0, i + 1), ".git")),
  );
}

function readFilters(configuration: Json | undefined): {
  events: { source: string; detailType: string | null }[];
  problems: string[];
} {
  const events: { source: string; detailType: string | null }[] = [];
  const problems: string[] = [];
  for (const filter of asArray(asObject(configuration)?.Filters)) {
    const raw = asObject(filter)?.Pattern;
    let pattern: JsonObject | null = null;
    try {
      pattern = typeof raw === "string" ? asObject(JSON.parse(raw) as Json) : asObject(raw);
    } catch {
      problems.push(`filter pattern is not JSON: ${String(raw)}`);
      continue;
    }
    const sources = asArray(pattern?.source);
    const detailTypes = asArray(pattern?.["detail-type"]);
    if (
      sources.length === 0 ||
      !sources.every((s) => typeof s === "string") ||
      !detailTypes.every((d) => typeof d === "string")
    ) {
      problems.push(`filter pattern is not a plain list of sources and detail-types: ${raw}`);
      continue;
    }
    for (const source of sources as string[]) {
      if (detailTypes.length === 0) events.push({ source, detailType: null });
      for (const detailType of detailTypes as string[]) events.push({ source, detailType });
    }
  }
  return { events, problems };
}

function tableKeys(props: JsonObject): string[] {
  const types = new Map<string, string>();
  for (const attribute of asArray(props.AttributeDefinitions)) {
    const a = asObject(attribute);
    if (typeof a?.AttributeName === "string") {
      types.set(a.AttributeName, String(a.AttributeType ?? "?"));
    }
  }
  return asArray(props.KeySchema).map((key) => {
    const k = asObject(key);
    const name = String(k?.AttributeName ?? "?");
    return `${name} (${types.get(name) ?? "?"}, ${String(k?.KeyType ?? "?")})`;
  });
}

const READ = /:(Get|BatchGet|Query|Scan|Receive|List|Select|ConditionCheck|Subscribe)/;
const WRITE =
  /:(Put|BatchWrite|Update|Delete|Send|Publish|Write|Create|Abort|Restore|ChangeMessage|Purge)/;
/** Consuming a queue deletes and hides messages, which is reading it, not writing to it. */
const CONSUME = /^sqs:(DeleteMessage|ChangeMessageVisibility)/;

function accessKinds(action: string): ("read" | "write")[] {
  if (action === "*" || action.endsWith(":*")) return ["read", "write"];
  if (CONSUME.test(action)) return ["read"];
  if (WRITE.test(action)) return ["write"];
  if (READ.test(action)) return ["read"];
  return [];
}

/** The logical ID in `{ Ref: id }` or `{ "Fn::GetAtt": [id, attribute] }`, if any. */
export function referencedId(value: Json | undefined): string | null {
  const object = asObject(value);
  if (!object) return null;
  if (typeof object.Ref === "string") return object.Ref;
  const getAtt = object["Fn::GetAtt"];
  if (Array.isArray(getAtt) && typeof getAtt[0] === "string") return getAtt[0];
  return null;
}

/** Finds `Fn::GetAtt: [id, attribute]` of a resource of the given type anywhere in a value. */
function findGetAtt(
  value: Json | undefined,
  attribute: string,
  type: string,
  resources: Record<string, Resource>,
): string | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findGetAtt(item, attribute, type, resources);
      if (found) return found;
    }
    return null;
  }
  const object = asObject(value);
  if (!object) return null;
  const getAtt = object["Fn::GetAtt"];
  if (
    Array.isArray(getAtt) &&
    typeof getAtt[0] === "string" &&
    getAtt[1] === attribute &&
    resources[getAtt[0]]?.Type === type
  ) {
    return getAtt[0];
  }
  for (const child of Object.values(object)) {
    const found = findGetAtt(child, attribute, type, resources);
    if (found) return found;
  }
  return null;
}

function asObject(value: Json | undefined): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function asArray(value: Json | undefined): Json[] {
  return Array.isArray(value) ? value : [];
}

function toList(value: Json | undefined): Json[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
