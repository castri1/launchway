import { ALLOWED_ORIGINS_VARIABLE } from "@launchway/common";
import {
  Aspects,
  CfnOutput,
  Duration,
  Lazy,
  RemovalPolicy,
  Stack,
  Tokenization,
} from "aws-cdk-lib";
import {
  AccessLogFormat,
  AuthorizationType,
  type CfnMethod,
  CfnModel,
  Cors,
  EndpointType,
  type IModel,
  Integration,
  LambdaIntegration,
  LogGroupLogDestination,
  Method,
  MethodLoggingLevel,
  Model,
  type RequestValidator,
  ResponseType,
  RestApi,
} from "aws-cdk-lib/aws-apigateway";
import { CfnApiMapping } from "aws-cdk-lib/aws-apigatewayv2";
import type { Alarm } from "aws-cdk-lib/aws-cloudwatch";
import { Grant, type IGrantable } from "aws-cdk-lib/aws-iam";
import { type IFunction, Function as LambdaFunction } from "aws-cdk-lib/aws-lambda";
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";
import { StringParameter } from "aws-cdk-lib/aws-ssm";
import { CfnWebACLAssociation } from "aws-cdk-lib/aws-wafv2";
import { Construct } from "constructs";
import { errorCountAlarm } from "./alarms.ts";
import { ProjectStack } from "./app.ts";
import { platformParameters } from "./parameters.ts";
import { suppress } from "./suppress.ts";

/**
 * API Gateway's default integration timeout, the longest a REST API waits for a Lambda function
 * ("Amazon API Gateway quotas", integration timeout for Regional APIs: 50 milliseconds to 29
 * seconds). After it, API Gateway answers 504 while the function keeps running.
 */
export const API_INTEGRATION_TIMEOUT = Duration.seconds(29);

/** A JSON Schema object, such as one from the domain's `libs/contracts`. */
export type JsonSchema = Record<string, unknown>;

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";

export interface RouteOptions {
  /**
   * Makes this route callable without authentication. A written reason is required; it
   * appears in the pull request and the synthesized output. Default: IAM authorization.
   */
  readonly public?: { readonly reason: string };
  /** JSON Schema the request body must match. API Gateway rejects other bodies with 400. */
  readonly body?: JsonSchema;
  /**
   * Query strings and headers, such as `{ "method.request.header.Idempotency-Key": true }`
   * (true: required). The CORS preflight allows every header that a route declares here.
   */
  readonly requestParameters?: Record<string, boolean>;
}

export interface ProjectApiProps {
  readonly description?: string;
  /**
   * Path on the account's API address, such as `orders` or `orders/invoices`: the project's
   * domain, or a path under it. Required, and unique in the account: two APIs on the same path
   * would collide (`pnpm check:templates` fails on that). Used only when the environment turns
   * on `projectApis.mapToDomain`; routes are relative to it.
   */
  readonly basePath: string;
  /** Requests per second across the stage, and the burst above it. Default: 50 and 100. */
  readonly throttle?: { readonly rateLimit: number; readonly burstLimit: number };
  /** How long access and error logs are kept. Default: one month. */
  readonly logRetention?: RetentionDays;
  /**
   * Creates the server-error alarm: it fires when the stage answers at least one 5XX in 5
   * minutes, and notifies the account's alerts topic ($0.10 a month after the account's first 10
   * alarms). Default: true.
   */
  readonly alarms?: boolean;
}

/**
 * The project's API Gateway REST API (design.md section 5, "Entry points"), regional, with:
 * - IAM authorization on every route, unless a route is marked public with a reason;
 * - one request validator, and body schemas through `addRoute(..., { body })`;
 * - access logs and error logs, kept one month, and stage throttling;
 * - CORS for the environment's `allowedOrigins` only (none when the list is empty): preflight
 *   answers, which allow CDK's default headers and every header a route declares in
 *   `requestParameters`; the header on API Gateway's own 4XX and 5XX responses; and the list in
 *   the `ALLOWED_ORIGINS` variable of every Lambda handler, for `corsHeaders()` from
 *   `@launchway/common`;
 * - a mapping on the account's API address at `/<domain>[/<sub-path>]` when the environment
 *   turns on `projectApis.mapToDomain`;
 * - the account's WAF rules when the environment turns on `projectApis.attachWaf`.
 *   Both switches are separate from `dnsDomain` and `security.waf`, which create the account
 *   resources: a project can only use them once the account setup is deployed, so they are
 *   turned on in a later pull request (platform/config/environments.ts, `ProjectApiSwitches`);
 * - an alarm on the stage's 5XX errors that notifies the account's alerts topic.
 *
 * API Gateway writes logs only once the account's API Gateway CloudWatch role is set, which the
 * account setup does.
 */
export class ProjectApi extends Construct {
  readonly restApi: RestApi;
  /** The base path on the custom domain, such as `orders`. */
  readonly basePath: string;
  /** The alarm on the stage's `5XXError` metric, unless `alarms: false`. */
  readonly serverErrorAlarm?: Alarm;
  private readonly validator: RequestValidator;
  private readonly origins: readonly string[];
  private readonly publicMethods = new Set<Method>();

  constructor(scope: Construct, id: string, props: ProjectApiProps) {
    super(scope, id);
    const stack = ProjectStack.of(this);
    const env = stack.config;
    if (props?.basePath === undefined) {
      throw new Error(
        `ProjectApi ${id}: basePath is required, such as { basePath: "${stack.domain}" } or { basePath: "${stack.domain}/<sub-path>" }. It must be unique in the account.`,
      );
    }
    this.basePath = checkBasePath(props.basePath, stack.domain);
    const production = stack.production;
    const retention = props.logRetention ?? RetentionDays.ONE_MONTH;
    const removalPolicy = production ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY;
    const stageName = env.name;

    const accessLogs = new LogGroup(this, "AccessLogs", { retention, removalPolicy });
    const origins = env.allowedOrigins ?? [];
    this.origins = origins;

    this.restApi = new RestApi(this, "Api", {
      restApiName: `${stack.domain}-${stack.project}-${env.name}`,
      description: props.description ?? `${stack.domain}/${stack.project} API`,
      endpointConfiguration: { types: [EndpointType.REGIONAL] },
      // The account-wide API Gateway CloudWatch role belongs to the account setup.
      cloudWatchRole: false,
      defaultMethodOptions: { authorizationType: AuthorizationType.IAM },
      ...(origins.length > 0
        ? {
            defaultCorsPreflightOptions: {
              allowOrigins: [...origins],
              allowMethods: Cors.ALL_METHODS,
              // Routes are added after the API, so the list is read when the template is
              // written: the defaults, then every header a method declares.
              allowHeaders: [Lazy.string({ produce: () => this.preflightHeaders().join(",") })],
            },
          }
        : {}),
      deployOptions: {
        stageName,
        accessLogDestination: new LogGroupLogDestination(accessLogs),
        accessLogFormat: AccessLogFormat.jsonWithStandardFields({
          caller: true,
          httpMethod: true,
          ip: true,
          protocol: true,
          requestTime: true,
          resourcePath: true,
          responseLength: true,
          status: true,
          user: true,
        }),
        // Errors only, and never request or response bodies, which may hold personal data.
        loggingLevel: MethodLoggingLevel.ERROR,
        dataTraceEnabled: false,
        metricsEnabled: false,
        throttlingRateLimit: props.throttle?.rateLimit ?? 50,
        throttlingBurstLimit: props.throttle?.burstLimit ?? 100,
      },
    });

    // API Gateway creates the error log group itself, kept forever; create it first, with a retention.
    const executionLogs = new LogGroup(this, "ExecutionLogs", {
      logGroupName: `API-Gateway-Execution-Logs_${this.restApi.restApiId}/${stageName}`,
      retention,
      removalPolicy,
    });
    this.restApi.deploymentStage.node.addDependency(executionLogs);

    if (origins.length > 0) this.addCorsToGatewayResponses(origins);

    this.validator = this.restApi.addRequestValidator("Validator", {
      validateRequestBody: true,
      validateRequestParameters: true,
    });

    suppress(
      this,
      "AwsSolutions-COG4",
      "Routes use IAM (SigV4) authorization by default, as design.md section 5 decides; a Cognito authorizer is a per-project choice.",
    );
    // The project switches, not `security.waf` and `dnsDomain`: those create the web ACL and
    // the domain in the account setup, which a person deploys before projects may use them.
    if (env.projectApis?.attachWaf !== true) {
      suppress(
        this,
        "AwsSolutions-APIG3",
        "WAF is an optional module with a monthly cost; projectApis.attachWaf is off for this environment in platform/config/environments.ts.",
      );
    } else {
      const association = new CfnWebACLAssociation(this, "Waf", {
        resourceArn: this.restApi.deploymentStage.stageArn,
        webAclArn: StringParameter.valueForStringParameter(this, platformParameters.wafApiAclArn),
      });
      association.node.addDependency(this.restApi.deploymentStage);
    }

    if (env.projectApis?.mapToDomain === true) {
      const mapping = new CfnApiMapping(this, "Mapping", {
        domainName: StringParameter.valueForStringParameter(this, platformParameters.apiDomainName),
        apiId: this.restApi.restApiId,
        stage: stageName,
        apiMappingKey: this.basePath,
      });
      mapping.node.addDependency(this.restApi.deploymentStage);
    }

    new CfnOutput(this, "Url", { value: this.restApi.url });

    if (props.alarms ?? true) {
      // Stage-level metrics (ApiName and Stage) are sent without detailed metrics, which stay off.
      this.serverErrorAlarm = errorCountAlarm(
        this,
        "ServerErrorAlarm",
        this.restApi.deploymentStage.metricServerError(),
        `${this.node.path}: the API answered 5XX (a failed or timed-out integration, or an API Gateway error). Read the function logs and the API's error logs.`,
      );
    }

    // The CORS preflight methods, on every resource however it was created, are public: a
    // preflight request carries no credentials.
    Aspects.of(this).add({
      visit: (node) => {
        if (
          node instanceof Method &&
          !this.publicMethods.has(node) &&
          isCorsPreflight(node, this.origins)
        ) {
          suppress(
            node,
            "AwsSolutions-APIG4",
            "CORS preflight (OPTIONS) requests carry no credentials; this mock integration only returns the allowed origins.",
          );
          this.publicMethods.add(node);
        }
      },
    });
    this.node.addValidation({ validate: () => this.unauthorizedMethods() });
  }

  /**
   * Adds a route. The path is relative to the base path: with `basePath: "orders"`, the route
   * `"/{orderId}"` answers `/orders/{orderId}` on the account's API address. The handler is a
   * Lambda function (proxy integration, which also gets `ALLOWED_ORIGINS`) or any integration.
   * A Lambda function's timeout must be under API Gateway's 29-second integration timeout.
   *
   * @example
   * api.addRoute("POST", "/", createOrder, { body: createOrderSchema });
   * api.addRoute("GET", "/{orderId}", getOrder);
   * api.addRoute("GET", "/health", health, { public: { reason: "Load balancer health check; returns no data." } });
   */
  addRoute(
    method: HttpMethod,
    path: string,
    handler: IFunction | Integration,
    options: RouteOptions = {},
  ): Method {
    if (!path.startsWith("/")) {
      throw new Error(`ProjectApi.addRoute(): path "${path}" must start with "/".`);
    }
    const resource = this.restApi.root.resourceForPath(path);
    const integration =
      handler instanceof Integration
        ? handler
        : new LambdaIntegration(handler, { allowTestInvoke: false });
    if (handler instanceof LambdaFunction) {
      checkHandlerTimeout(method, path, handler);
      handler.addEnvironment(ALLOWED_ORIGINS_VARIABLE, this.origins.join(","));
    }

    let model: IModel | undefined;
    if (options.body) {
      model = this.bodyModel(`${method}${path}`, options.body);
    }
    const added = resource.addMethod(method, integration, {
      requestValidator: this.validator,
      // API Gateway validates a body only against the model of its Content-Type, and skips
      // validation when none matches. `$default` applies the model to every other content type.
      ...(model ? { requestModels: { "application/json": model, $default: model } } : {}),
      ...(options.requestParameters ? { requestParameters: options.requestParameters } : {}),
      ...(options.public ? { authorizationType: AuthorizationType.NONE } : {}),
    });
    if (options.public) {
      suppress(added, "AwsSolutions-APIG4", options.public.reason);
      this.publicMethods.add(added);
    }
    return added;
  }

  /**
   * Allows a role to call routes. The path is the route's path as given to `addRoute()`, without
   * the base path, and may end in `*`: `grantInvoke(otherFn, "GET", "/*")` allows every GET
   * route, such as `/{orderId}`.
   */
  grantInvoke(grantee: IGrantable, method: HttpMethod | "*", path: string): Grant {
    return Grant.addToPrincipal({
      grantee,
      actions: ["execute-api:Invoke"],
      resourceArns: [
        this.restApi.arnForExecuteApi(method, path, this.restApi.deploymentStage.stageName),
      ],
    });
  }

  /** The URL of the stage, such as `https://abc123.execute-api.us-east-1.amazonaws.com/staging/`. */
  get url(): string {
    return this.restApi.url;
  }

  private bodyModel(key: string, schema: JsonSchema): IModel {
    const id = `Body${key.replace(/[^A-Za-z0-9]/g, "")}`;
    // API Gateway supports JSON Schema draft 4.
    const { $schema: _ignored, $id: _alsoIgnored, ...rest } = schema;
    const document = { $schema: "http://json-schema.org/draft-04/schema#", ...rest };
    const cfn = new CfnModel(this, id, {
      restApiId: this.restApi.restApiId,
      contentType: "application/json",
      schema: document,
    });
    // A schema change must create a new deployment, or the stage keeps the old one.
    this.restApi.latestDeployment?.addToLogicalId({ model: document });
    this.restApi.latestDeployment?.node.addDependency(cfn);
    return Model.fromModelName(this, `${id}Ref`, cfn.ref);
  }

  /**
   * API Gateway's own error responses (missing authentication, invalid body, throttling,
   * integration failures) carry the CORS header too, so a browser shows the real status to the
   * allowed sites instead of a CORS error. A gateway response can't choose a header per origin:
   * with one allowed origin it returns that origin; with several it returns the request's
   * `Origin`. These responses hold only API Gateway's error message, and routes use IAM
   * (SigV4) authorization, which a browser never adds on its own, so no other site can read
   * anything with them that it couldn't get by calling the API directly.
   */
  private addCorsToGatewayResponses(origins: readonly string[]): void {
    const [only] = origins;
    const allowOrigin =
      origins.length === 1 && only !== undefined ? `'${only}'` : "method.request.header.Origin";
    for (const type of [ResponseType.DEFAULT_4XX, ResponseType.DEFAULT_5XX]) {
      this.restApi.addGatewayResponse(`Cors${type.responseType}`, {
        type,
        responseHeaders: { "Access-Control-Allow-Origin": allowOrigin, Vary: "'Origin'" },
      });
    }
  }

  /**
   * The headers a preflight allows: CDK's defaults, then every header that a method of this API
   * declares in its request parameters (`method.request.header.<name>`), each once, compared
   * without case.
   */
  private preflightHeaders(): string[] {
    const headers = new Map<string, string>();
    const add = (name: string) => {
      if (!headers.has(name.toLowerCase())) headers.set(name.toLowerCase(), name);
    };
    for (const name of Cors.DEFAULT_HEADERS) add(name);
    for (const method of this.restApi.methods) {
      const params = (method.node.defaultChild as CfnMethod).requestParameters;
      if (params === undefined || Tokenization.isResolvable(params)) continue;
      for (const key of Object.keys(params)) {
        const header = /^method\.request\.header\.(.+)$/.exec(key)?.[1];
        if (header !== undefined) add(header);
      }
    }
    return [...headers.values()];
  }

  private unauthorizedMethods(): string[] {
    const errors: string[] = [];
    for (const method of this.restApi.methods) {
      const cfn = method.node.defaultChild as CfnMethod;
      const preflight = isCorsPreflight(method, this.origins);
      if (
        cfn.authorizationType === AuthorizationType.NONE &&
        !this.publicMethods.has(method) &&
        !preflight
      ) {
        errors.push(
          `${method.httpMethod} ${method.resource.path} has no authorization. Use api.addRoute(..., { public: { reason: "…" } }) to make a route public on purpose.`,
        );
      }
    }
    return errors;
  }
}

/**
 * A CORS preflight method as `defaultCorsPreflightOptions` creates it for the API's allowed
 * origins: OPTIONS, unauthenticated, a MOCK integration whose `Access-Control-Allow-Origin` is
 * one of `origins` (never `'*'`), and at most the response template that CDK adds to echo the
 * request's origin when it is one of the others. Anything else, such as an OPTIONS method
 * proxied to a Lambda function or a mock that allows any origin, is a route and needs
 * `public: { reason }`. With no allowed origins, no method is a preflight.
 */
function isCorsPreflight(method: Method, origins: readonly string[]): boolean {
  if (method.httpMethod !== "OPTIONS" || origins.length === 0) return false;
  const cfn = method.node.defaultChild as CfnMethod;
  if (cfn.authorizationType !== AuthorizationType.NONE) return false;
  const integration = Stack.of(method).resolve(cfn.integration) as
    | {
        type?: string;
        integrationResponses?: {
          responseParameters?: Record<string, unknown>;
          responseTemplates?: Record<string, unknown>;
        }[];
      }
    | undefined;
  const responses = integration?.integrationResponses ?? [];
  if (integration?.type !== "MOCK" || responses.length === 0) return false;
  const allowed = new Set(origins.map((o) => `'${o}'`));
  return responses.every((r) => {
    const origin = r.responseParameters?.["method.response.header.Access-Control-Allow-Origin"];
    const templates = Object.values(r.responseTemplates ?? {});
    return (
      typeof origin === "string" &&
      allowed.has(origin) &&
      templates.every((t) => typeof t === "string" && isOriginEcho(t, origins))
    );
  });
}

/**
 * True for the response template that CDK's CORS preflight adds with several allowed origins:
 * it returns the request's origin when it equals one of them. The origins it compares with must
 * all be allowed; any other template that sets the header is not accepted.
 */
function isOriginEcho(template: string, origins: readonly string[]): boolean {
  if (!template.includes("Access-Control-Allow-Origin")) return true;
  // The origins it compares with; `$origin == ""` only looks for the header in lower case.
  const compared = [...template.matchAll(/\$origin == "([^"]+)"/g)].map((m) => m[1] as string);
  if (compared.length === 0 || !compared.every((o) => origins.includes(o))) return false;
  return template === corsEchoTemplate(compared);
}

/** CDK's preflight response template for the allowed origins after the first. */
function corsEchoTemplate(origins: readonly string[]): string {
  return [
    '#set($origin = $input.params().header.get("Origin"))',
    '#if($origin == "")',
    '  #set($origin = $input.params().header.get("origin"))',
    "#end",
    `#if(${origins.map((o) => `$origin == "${o}"`).join(" || ")})`,
    "  #set($context.responseOverride.header.Access-Control-Allow-Origin = $origin)",
    "#end",
  ].join("\n");
}

/**
 * Fails when a Lambda handler may run as long as API Gateway waits, or longer: API Gateway would
 * answer 504 while the function keeps running (and is billed), and the caller may retry a call
 * that then succeeds twice.
 */
function checkHandlerTimeout(method: HttpMethod, path: string, handler: LambdaFunction): void {
  const timeout = handler.timeout;
  if (timeout === undefined || timeout.isUnresolved()) return;
  const limit = API_INTEGRATION_TIMEOUT.toSeconds();
  if (timeout.toSeconds() >= limit) {
    throw new Error(
      `ProjectApi.addRoute(): ${method} ${path}: the Lambda function ${handler.node.path} has a ${timeout.toSeconds()}-second timeout, but API Gateway waits at most ${limit} seconds for it and then answers 504 while the function keeps running. Give it a shorter timeout, such as new ProjectFunction(..., { timeout: Duration.seconds(10) }).`,
    );
  }
}

function checkBasePath(basePath: string, domain: string): string {
  const trimmed = basePath.replace(/^\/+|\/+$/g, "");
  const segments = trimmed.split("/");
  if (segments[0] !== domain || segments.some((s) => !/^[a-z0-9][a-z0-9-]*$/.test(s))) {
    throw new Error(
      `ProjectApi: base path "${basePath}" is outside the domain "${domain}". Use "${domain}" or "${domain}/<sub-path>", with lowercase letters, digits and dashes.`,
    );
  }
  return trimmed;
}
