# @launchway/cdk-patterns

Shared CDK patterns with secure, low-cost defaults (design.md section 7). Every export has a
doc comment; the tests in `src/*.test.ts` show each pattern in use.

```ts
import { join } from "node:path";
import { Duration } from "aws-cdk-lib";
import {
  EventSubscription, launchwayApp, nodeCode, PlatformBus, ProjectApi, ProjectFunction,
  pythonCode, QueueWorker,
} from "@launchway/cdk-patterns";

launchwayApp({
  domain: "orders",
  project: "orders-api",
  build: (stack) => {
    const handler = new ProjectFunction(stack, "Handler", {
      code: nodeCode(join(import.meta.dirname, "../app/src/handler.ts")),
      // Under API Gateway's 29-second integration timeout; addRoute() fails otherwise.
      timeout: Duration.seconds(10),
    });
    PlatformBus.of(stack).grantPublish(handler); // sets EVENT_BUS_ARN and EVENT_SOURCE
    const api = new ProjectApi(stack, "Api", { basePath: "orders" });
    // Routes are relative to the base path: this is POST /orders on the account's API address.
    api.addRoute("POST", "/", handler, { body: createOrderSchema });
  },
});
```

| Export | What it is |
|---|---|
| `launchwayApp({ domain, project, build })` | One `ProjectStack` per environment (`<domain>-<project>-<env>`), tags, cdk-nag and Launchway checks. `LAUNCHWAY_ENVIRONMENT=staging` or `-c environment=staging` synthesizes one environment. Every infra `main.ts` uses it: `pnpm check:templates` fails on templates from an app without the checks (see "Checks on synthesis" below). |
| `launchwayDomainApp({ domain, build })` | The same for a domain's own infrastructure (`domains/<domain>/infra`): stacks `<domain>-infra-<env>`, tagged `project=infra`, and `stack.domainInfra` is true. The project name `infra` is reserved for it. |
| `suppress(construct, ruleId, reason)` | The only way to accept a check finding. See "Accepting a finding" below. |
| `listSuppressions(scope)` | Every suppression of a check under a scope, in any form, and whether `suppress()` wrote it. |
| `nodeCode(entry)`, `pythonCode(projectDir, package, handler)` | Lambda code, bundled locally without Docker (esbuild; uv for ARM64 and Lambda's glibc 2.34, `aarch64-manylinux_2_34`). The bundle, and so the asset hash, depends only on the code and the lockfile, not on the checkout folder, so a pipeline run that changes no code doesn't update the function. |
| `ProjectFunction`, `VpcLambda` | Lambda on ARM64 with JSON logs kept one month, a role that only writes them, and an error alarm. The default timeout is 30 seconds; a function behind `ProjectApi` needs less (see "Alarms and timeouts"). `VpcLambda` runs in the private subnets; its role gets only the six EC2 network-interface actions Lambda needs, not `AWSLambdaVPCAccessExecutionRole`. |
| `QueueWorker` | SQS queue → Lambda, with a dead-letter queue, partial batch failures and a DLQ alarm. The visibility timeout is six times the function timeout plus `maxBatchingWindow`. |
| `EventSubscription`, `PlatformBus` | Subscription to the shared `platform` bus, with a DLQ alarm; `grantPublish()` for producers. `maxBatchSize` (10 for a queue, 100 for a function), `maxRetryAttempts` (0–185) and `maxEventAge` (1 minute to 24 hours) are checked on synthesis. |
| `ProjectApi` | Regional REST API: IAM auth by default, body validation, logs, throttling, CORS, custom-domain mapping and WAF from the environment's `projectApis` switches, and a 5XX alarm. `basePath` is required. |
| `DomainFlags`, `DomainFlags.fromDomain(scope, domain).grantRead(fn)` | A domain's feature flags in AWS AppConfig, from `domains/<domain>/infra/flags.json`; projects read their own domain's flags. See "Feature flags" below. |

## Secure defaults worth knowing

- **Publishing is scoped to the project.** `grantPublish()` allows `events:PutEvents` only for
  events whose `source` is the project's own `<domain>.<project>` (`events:source`, with a
  `Null` check so a call without a source can't pass). Publish with the `EVENT_SOURCE` value.
- **Request bodies are always validated.** A route's `body` schema is attached for
  `application/json` and for `$default`, so a request with another `Content-Type` is validated
  too instead of skipping validation.
- **Only CORS preflights skip authentication.** The OPTIONS methods that CORS creates are
  public: a MOCK integration whose `Access-Control-Allow-Origin` is one of the environment's
  allowed origins (never `'*'`), with at most CDK's template that echoes the request's origin
  when it is another allowed one. Any other unauthenticated method, including an OPTIONS method
  you add yourself that allows any origin, fails synthesis unless it is a route with
  `public: { reason }`. With no allowed origins, no OPTIONS method is public.
- **Every alarm notifies someone.** Every alarm a pattern creates sends to the SNS topic in
  `/platform/alerts/topic-arn`. `alarms: false` on a pattern creates none of its alarms; with
  it on every pattern of a stack, the stack reads no topic. See "Alarms and timeouts".
- **Prod keeps data.** In production (`isProduction`: the environments with `production: true`, or the last one), DynamoDB tables (`Table` and `TableV2`, on
  every replica) get deletion protection and point-in-time recovery unless set explicitly, and
  tables, global tables and SQS queues are retained when removed or replaced.

## Alarms and timeouts

Each pattern creates these alarms unless it gets `alarms: false`:

| Pattern | Alarms | Fires when (one 5-minute period) |
|---|---|---|
| `ProjectFunction`, `VpcLambda` | 1: `Errors` | the function fails at least once: an error it throws, a timeout, no memory left |
| `QueueWorker` | 2: its function's `Errors` alarm, and the dead-letter alarm | a message is in the dead-letter queue |
| `EventSubscription` | 1: the dead-letter alarm (a function target keeps its own `Errors` alarm) | an event is in the dead-letter queue |
| `ProjectApi` | 1: `5XXError` on the stage | the stage answers at least one 5XX |

All of them use the `Sum` (or, for queues, `Maximum`) over 5 minutes, threshold 1, one
evaluation period, and treat missing data as not breaching: no traffic never alarms. An API
with two Lambda handlers has three alarms. CloudWatch charges $0.10 a month for each standard
alarm after the account's first 10; design.md section 5 lists pattern alarms as an accepted
default. `QueueWorker`'s `alarms: false` also turns off its function's alarm.

API Gateway waits at most 29 seconds for an integration (its default integration timeout, in
"Amazon API Gateway quotas"), then answers 504 while the function keeps running.
`ProjectApi.addRoute()` fails when a Lambda handler's timeout is 29 seconds or more, which
includes `ProjectFunction`'s 30-second default: give API handlers a shorter timeout, such as
`timeout: Duration.seconds(10)`. An `Integration` passed to `addRoute()` is not checked.

## Base paths

Every `ProjectApi` needs a `basePath`: the project's domain (`orders`) or a path under it
(`orders/invoices`). Routes are relative to it, and so are `grantInvoke()` paths:
`api.grantInvoke(otherFn, "GET", "/*")` allows every GET route of the API. A base path must be
unique in the account: `pnpm check:templates` fails when two synthesized templates map the same
path on the API domain in the same environment.

## WAF and the API domain: two pull requests

`ProjectApi` attaches to the account's web ACL and maps itself on `api.<dnsDomain>` only when
the environment's **project** switches say so, in `platform/config/environments.ts`:

```ts
projectApis: { attachWaf: false, mapToDomain: false },
```

They are separate from `security.waf` and `dnsDomain`, which create the web ACL and the domain
in the account setup. A person deploys the account setup from a laptop, but every project
deploys through its own pipeline as soon as `environments.ts` changes. If projects read
`/platform/waf/api-acl-arn` or `/platform/api/domain-name` before the account stack that
publishes them is deployed, their pipelines fail. So turning either on takes two pull requests:

1. Turn on `security.waf` (or set `dnsDomain` and `hostedZoneId`). Merge, then a person runs
   `pnpm account:deploy <environment>`. Projects don't change.
2. Turn on `projectApis.attachWaf` (or `projectApis.mapToDomain`) for that environment. Merge:
   every project's pipeline attaches its API.

Validation rejects `attachWaf` without `security.waf`, and `mapToDomain` without `dnsDomain`.
Turning off goes the other way: first the project switch (projects detach), then the account
setting and `pnpm account:deploy`.

## CORS in handlers

When the environment sets `allowedOrigins`, `ProjectApi` answers preflight requests, and adds
`Access-Control-Allow-Origin` to API Gateway's own 4XX and 5XX responses (with one origin, that
origin; with several, the request's `Origin`, since a gateway response can't choose per origin;
these responses carry only API Gateway's error message).

The preflight allows CDK's default request headers (`Content-Type`, `X-Amz-Date`,
`Authorization`, `X-Api-Key`, `X-Amz-Security-Token`, `X-Amz-User-Agent`) and every header that
a method of the API declares in its request parameters, such as
`addRoute("POST", "/", fn, { requestParameters: { "method.request.header.Idempotency-Key": true } })`.
The list is read when the template is written, so routes added after the `ProjectApi` count, on
every resource's preflight.

Responses from your Lambda functions need the CORS headers too. `addRoute()` gives each Lambda
handler the list in `ALLOWED_ORIGINS`; use `corsHeaders()` from `@launchway/common`, which has
no CDK dependency. It returns `Access-Control-Allow-Origin` only for an allowed origin, and
`Vary: Origin` always, so a cache never serves one site's response to another:

```ts
import { corsHeaders } from "@launchway/common";

return {
  statusCode: 201,
  headers: { ...corsHeaders(event.headers.origin), "content-type": "application/json" },
  body: JSON.stringify(order),
};
```

## Checks on synthesis

`launchwayApp()` (through `addChecks(app)`) registers three CDK validation plugins on the app:
cdk-nag's AWS Solutions rules, the Launchway rules (`Launchway-NoCustomerManagedKey`,
`Launchway-NoIamUser`, `Launchway-LambdaArm64` as a warning), and `LaunchwaySuppressions`, which
rejects any suppression that `suppress()` did not write. They run after the templates are
written and every construct validation has run, and an error in any of them fails synthesis.

It also marks every template of the app (`"Metadata": { "Launchway::Checks": ["AwsSolutions",
"Launchway", "LaunchwaySuppressions"] }`). `pnpm check:templates` fails on a synthesized
template without that mark, so an infra `main.ts` that builds its app with `new App()` instead
of `launchwayApp()` can't skip cdk-nag unnoticed. It also requires CDK's
`cdk.out/validation-report.json` in every `cdk.out/` folder with templates, and fails if that
report records a failed check. The report alone can't show that cdk-nag ran: CDK writes it for
every app (its built-in CloudFormation validation is a plugin too), and it lists only findings,
so a clean run with cdk-nag and an app without it both write `"pluginReports": []`. An app that
is not a project, such as account setup, calls `addChecks(app)` itself. Stacks inside a nested
`Stage` are not marked: create stacks directly in the app.

## Accepting a finding

An error from the rule packs fails synthesis, names the rule, and says how to accept it:

```
FATAL The SQS queue does not require requests to use SSL. ... (AwsSolutions)
   orders-orders-api-staging/Queue/Resource aws-cdk-lib.aws_sqs.CfnQueue
   Suggested fix: Fix the resource. If the finding is accepted, add suppress(construct, "AwsSolutions-SQS4", "<why it does not apply, at least 20 characters>") from @launchway/cdk-patterns, ...
   Rule AwsSolutions::AwsSolutions-SQS4
```

Errors are reported as `FATAL` so that CDK does not offer `Acknowledge with '…'`: use
`suppress(construct, ruleId, reason)` from `@launchway/cdk-patterns`, never
`Validations.of(x).acknowledge()`.

- The rule ID may be copied in any form the error or cdk-nag shows: `AwsSolutions-IAM5`,
  `AwsSolutions-IAM5[Resource::*]` (one finding), `AwsSolutions::AwsSolutions-IAM5[...]` (with
  the pack prefix), or cdk-nag 2's `suppress(construct, { id, reason, appliesTo: [...] })`.
- The reason needs at least 20 characters and says why the rule doesn't apply or why the risk
  is accepted.
- Suppress on the construct that has the finding or one of its parents, never on a whole stack
  or app: a stack-wide suppression also hides findings in resources added later.
- Synthesis fails on any other suppression of these rules: `Validations.of(x).acknowledge()`
  with or without the pack prefix, raw `aws:cdk:acknowledged-rules` metadata, or cdk-nag 2's
  `cdk_nag` metadata. The `LaunchwaySuppressions` plugin reads the construct tree when cdk-nag
  does, so this includes an acknowledgement added late, such as inside a construct's
  `node.addValidation()`, on a resource or on a whole stack. Its findings are `FATAL` too.

## SSM parameters read during deployment

All are `String` parameters published by the account setup; lists are comma-separated.

| Name | Read by |
|---|---|
| `/platform/network/vpc-id` | `VpcLambda`, `platformVpc()` |
| `/platform/network/private-subnet-ids` (3, one per zone) | `VpcLambda`, `platformVpc()` |
| `/platform/network/availability-zones` (3) | `platformAvailabilityZones()` |
| `/platform/events/bus-arn` | `EventSubscription`, `PlatformBus` |
| `/platform/api/domain-name` | `ProjectApi`, only when the environment turns on `projectApis.mapToDomain` |
| `/platform/waf/api-acl-arn` | `ProjectApi`, only when the environment turns on `projectApis.attachWaf` |
| `/platform/alerts/topic-arn` | every pattern alarm (`ProjectFunction`, `VpcLambda`, `QueueWorker`, `EventSubscription`, `ProjectApi`), unless `alarms: false`. The account setup (`pnpm account:deploy`) publishes it; until then a deployment with alarms fails on the missing parameter. |

The domain's own infrastructure (`domains/<domain>/infra`, deployed by its pipeline) publishes
these, read by `DomainFlags.fromDomain(scope, domain)`:

| Name | Read by |
|---|---|
| `/domains/<domain>/flags/application-id`, `…/environment-id`, `…/profile-id` | `DomainFlags.fromDomain(…)`, for `grantRead()` |

## Feature flags

A domain's flags are defined in `domains/<domain>/infra/flags.json` (schema:
`schemas/flags.schema.json`) and created by the domain's own infrastructure:

```ts
// domains/orders/infra/src/stack.ts, inside launchwayDomainApp({ domain: "orders", build })
new DomainFlags(stack, "Flags", { file: join(import.meta.dirname, "../flags.json") });
```

In each environment that is an AppConfig application named after the domain, an environment
named after the account's environment, a `feature-flags` profile (`AWS.AppConfig.FeatureFlags`)
with the values of `flags.json` for that environment (missing means off), and a deployment with
a strategy that deploys at once with no bake time (`RolloutStrategy.ALL_AT_ONCE` and the
predefined `AppConfig.AllAtOnce` bake for 10 minutes, and a deployment in progress blocks the
next one, which would delay a rollback). The IDs go to SSM: `/domains/<domain>/flags/application-id`,
`environment-id` and `profile-id` (`domainParameters(domain)`). Synthesis fails on a flag name
that isn't kebab-case (64 characters at most, AppConfig's limit), a missing description, or an
environment that isn't in `platform/config/environments.ts`. `DomainFlags` fails in a project's
stack: only `launchwayDomainApp()` stacks create flags.

A project reads them:

```ts
DomainFlags.fromDomain(stack, "orders").grantRead(getOrder);
```

- Only the stack's own domain is accepted; another domain fails synthesis.
- The IDs are read from SSM during deployment (no lookup at synthesis), so the domain's infra must
  be deployed to the environment first. When one merge changes both, the deploy workflow starts the
  domain's infra pipeline first and its projects' pipelines once it has deployed to the first
  environment (platform/pipelines/README.md, "Deploy order").
- The grant is `appconfig:StartConfigurationSession` and `appconfig:GetLatestConfiguration` on
  `arn:aws:appconfig:<region>:<account>:application/<app>/environment/<env>/configuration/<profile>`
  only (the `configuration` resource type in the Service Authorization Reference).
- A Lambda function also gets `LAUNCHWAY_FLAGS_APPLICATION`, `LAUNCHWAY_FLAGS_ENVIRONMENT` and
  `LAUNCHWAY_FLAGS_PROFILE`, which `isEnabled()` (`@launchway/flags`) and
  `launchway_flags.is_enabled()` read.

Each change to `flags.json` creates a new hosted configuration version and a new deployment;
CDK keeps old versions (`RETAIN`), so CloudFormation never deletes the version that is
deployed. `flags.json` is the only source of the values: a change made in the AppConfig console
is replaced by the next deployment. AppConfig has no fixed cost; requests cost $0.0000002 each
and $0.0008 per configuration received (December 2026).
