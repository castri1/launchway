# @launchway/knowledge

The knowledge model (design.md section 9): a catalog of the repository generated from the code,
and a local MCP server that answers questions from it.

| Command | What it does |
|---|---|
| `pnpm knowledge` | Runs `pnpm synth` (cached by Nx), then writes `docs/catalog/catalog.json` and `docs/catalog/README.md` |
| `pnpm knowledge --check` | Fails if those files differ from what the code produces; the last step of `pnpm check` |
| `pnpm knowledge --no-synth` | Uses the templates already in `cdk.out/` |
| `launchway-mcp` | The `launchway` MCP server (stdio), registered in `.mcp.json` (here `node node_modules/@launchway/knowledge/src/bin/launchway-mcp.ts`, so nothing but the server writes to stdout) |

MCP tools: `list_domains`, `describe_project(name)`, `find_event(name)`, `who_owns(path)`,
`search(query)`. The server reads `catalog.json` on every call. Feature flags: `list_domains`
lists each domain's flags (value per environment) and the projects that read them;
`describe_project` of a domain's infra (`<domain>-infra`) adds `definesFlags` (the flags, the file
to change them in, and the functions that read them), and of any project, `readsFlags` with the
flags its functions may read; `search` matches flag names and descriptions.

## Where each fact comes from

| Fact | Source |
|---|---|
| Domains, projects | Folders `domains/<d>/projects/<p>` (and `domains/<d>/infra`) |
| Language | `app/pyproject.toml` (Python) or `app/package.json` (TypeScript) |
| Nx names, `dependsOn`, `dependents`, libraries | The Nx project graph (`createProjectGraphAsync`) |
| Owners | `.github/CODEOWNERS`, last matching rule |
| Environments, stacks | `infra/cdk.out/manifest.json` |
| Routes | `AWS::ApiGateway::Method` and `Resource` in the templates, joined with `openapi.yaml` operations |
| Base path | `AWS::ApiGatewayV2::ApiMapping` key if the template has one (only when the environment turns on `projectApis.mapToDomain`), else the `basePath` of `new ProjectApi(...)` in the infra, else the domain (`ProjectApi`'s default) |
| Functions, triggers | `AWS::Lambda::Function`, API integrations, `AWS::Lambda::EventSourceMapping`, subscriber targets |
| Events published | A function role with `events:PutEvents` and its `EVENT_SOURCE` variable (set by `PlatformBus.grantPublish()`), matched with each schema's `x-launchway-source` (or, if a schema lacks it, the `{ source, detailType }` constants the contracts package exports) |
| Events consumed, edges | `AWS::EventsV2::Subscriber` filter patterns (`source`, `detail-type`) |
| Event schemas | `domains/<d>/libs/contracts/events/*.schema.json`; the name is `x-launchway-detail-type`, else `title` |
| Stores, access | DynamoDB tables, SQS queues, S3 buckets, SNS topics, RDS; read or write from the IAM policies of function and delivery roles |
| Feature flags (`Domain.flags`) | The domain infra's templates: the `AWS::AppConfig::ConfigurationProfile` of type `AWS.AppConfig.FeatureFlags` (made by `DomainFlags`) and its `HostedConfigurationVersion` content, one value per environment's stack. `flagsFile` is `domains/<d>/infra/flags.json` if it exists; if it does but no template has the profile, a warning |
| Flag readers (`Project.readsFlags`, `Domain.flagReaders`) | A function role allowed `appconfig:GetLatestConfiguration` (or `StartConfigurationSession`) on a resource built from the SSM parameters `/domains/<d>/flags/…` (or with the `LAUNCHWAY_FLAGS_APPLICATION` variable pointing at one), as `DomainFlags.fromDomain().grantRead()` sets up |
| Alarms | `AWS::CloudWatch::Alarm`, with the resource named in its dimensions |
| Suppressions | `aws:cdk:acknowledged-rules` in `<stack>.metadata.json`, which `suppress()` writes, with the declaring file (not the line, so unrelated edits don't change the catalog) from its stack trace |
| Construct IDs | `aws:cdk:logicalId` in `<stack>.metadata.json` |

A fact found in only some environments lists them in `environments`. Anything that looks wrong
(a route in `openapi.yaml` that is not deployed, an event with no producer, …) goes to
`warnings`.
