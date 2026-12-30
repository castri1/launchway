# Launchway: design

> This is Launchway's design: how a repository created with Launchway is laid out, deployed to
> AWS and checked, and why. In it, "a Launchway repository" means any repository created with
> `npx create-launchway`. Each one gets a copy of this document and of Launchway's decision
> records in `docs/launchway/`, refreshed by `pnpm launchway update`: read them there, don't edit
> them. A repository's own decisions go in its own `docs/decisions/`. Launchway's records are in
> [`decisions/`](decisions/README.md).

## 1. Goal

One GitHub repository where each project can be built in TypeScript or Python, defines its own infrastructure with CDK, and is deployed on its own through AWS CodePipeline. Creating a project, its pipeline, or a whole AWS account should take a few commands.

The ambition goes beyond one repository. **Launchway** is meant to be a base that whole new companies can be built on: one command creates a new repository with this whole setup, ready for AWS (section 10). It also has to be very friendly to coding agents, so that agents can build features in it safely and comfortably (section 9).

## 2. Decisions

| # | Decision |
|---|---|
| 1 | Code is grouped by **domain** (a business area), and each domain holds several projects. |
| 2 | A project's app is TypeScript or Python. Its infrastructure is always TypeScript CDK. |
| 3 | Shared infrastructure patterns are **optional**. Projects can use them, override them or use plain CDK. New patterns are added when a real use case appears. |
| 4 | Data belongs to a project, or to its **domain** when several of the domain's projects share an SQL database. Other domains reach it only through APIs or events. |
| 5 | All pipelines live in a **devops** account and deploy through an **ordered list of environments**, one AWS account each. The default is staging → prod; a Launchway repository can pick its own list, such as dev → qa → staging → prod. Production is marked in the list, and always needs an approval (section 5, "Environments"). |
| 6 | Accounts are prepared from a laptop, not from a pipeline (section 5). |
| 7 | An example domain, `orders`, shows the pieces working together. A new repository gets it only on request (section 8). |
| 8 | A domain that needs SQL gets **its own database in a shared Aurora cluster** by default, or **its own cluster** when it needs one. Each schema belongs to one project, which owns its migrations; other projects in the same domain may use it if they declare it. No project can reach another domain's data (section 5, "SQL databases"). |
| 9 | Each account has **one public address for HTTP APIs**. Each domain owns a path prefix on it, such as `/orders/…`, and each project behind it is its own **API Gateway REST API** (section 5, "Entry points"). |
| 10 | **Frontends** belong to domains and only publish static files. **Sites** combine frontends for one group of users, each with its own address and login. Frontends use Vite and React (section 5, "Frontends and sites"). |
| 11 | The repository is built for **coding agents** as well as people: layered instructions, one command per task, generators, checks with clear errors, and a knowledge model generated from the code (section 9). |
| 12 | The setup is published as **Launchway**: `npx create-launchway` creates a new repository, and repositories created with it receive updates (section 10). |
| 13 | Every repository comes with the **AWS plugin for agents** turned on, and uses the **Well-Architected Framework** as the design philosophy for anything built in it: all six pillars are weighed in every design, supported by pattern defaults, `cdk-nag` checks and on-demand reviews (section 9). |
| 14 | Security has a small **baseline that is always on**. Everything else, including WAF and CloudTrail, is an **optional module**: chosen in the CLI or turned on later with a switch, and deployed like the network (section 5, "Security controls"). There is no separate security account for now. |
| 15 | **Nothing that costs extra is forced.** Anything with a fixed cost is off by default and only turned on after asking, with its estimated cost shown. Costs that come with usage are listed before anything is deployed (section 5, "What costs money"). |

## 3. Repository layout

```
├─ domains/
│  └─ orders/
│     ├─ infra/                     # optional: CDK for resources the whole domain shares
│     ├─ libs/                      # code shared inside the domain
│     └─ projects/
│        ├─ orders-api/
│        │  ├─ app/                 # TypeScript
│        │  ├─ infra/               # CDK
│        │  └─ migrations/          # only if the project owns an SQL schema
│        └─ invoice-worker/
│           ├─ app/                 # Python
│           └─ infra/               # CDK (TypeScript)
├─ libs/                            # shared by every domain
│  ├─ ts/…
│  └─ py/…                          # launchway-common, launchway-flags
├─ sites/                           # one folder per site: address, login, menu, frontends
├─ platform/                        # the repository's own values and apps
│  ├─ config/                       # environments.ts: the only list of accounts and stages
│  ├─ accounts/                     # account setup app, deployed from a laptop
│  └─ pipelines/                    # pipelines app: creates every project's pipeline
├─ tools/                           # the repository's own tools, if any
├─ docs/                            # decisions/ (the repository's own), launchway/ (this design), catalog/
├─ AGENTS.md  CLAUDE.md             # instructions for agents (section 9)
├─ biome.json  tsconfig.base.json  pnpm-workspace.yaml  nx.json
└─ pyproject.toml  uv.lock
```

`platform/` sits next to `domains/` and is not a domain: it has no business logic, every domain depends on it, and part of it is deployed differently. It holds only the repository's values (`platform/config`) and the small apps that pass them to Launchway (`platform/accounts/main.ts`, `platform/pipelines/main.ts`).

Launchway itself is the code every Launchway repository shares: npm packages that the repository installs like any other dependency, in `node_modules/@launchway/` (section 10).

```
@launchway/cdk-patterns  common  flags        QueueWorker, VpcLambda…; shared TypeScript libraries
@launchway/config                             config types and checks, defineConfig, loadRepoConfig
@launchway/accounts  pipelines                the account setup and the pipelines, and their commands
@launchway/platform-shared                    deploy-unit discovery, AWS profile lookup
@launchway/nx  knowledge  repo-checks  release   generators, catalog, checks, release commands
create-launchway                              npx create-launchway: creates a new repository
```

The packages never import the repository's code or values: the config is passed to them (`launchwayApp({ config, … })`), and their commands find the repository from the current folder (`loadRepoConfig(findRepoRoot(process.cwd()))`). See [decision 0005](decisions/0005-packages.md). In Launchway's own repository they are workspace packages in `packages/`, run from source, next to `dev/`, the tooling for developing Launchway (`pnpm check:packages`, `pnpm e2e`), which is never published.

`domains/<domain>/infra/` holds resources that belong to the whole domain rather than to one project, such as the domain's own Aurora cluster or its database in the shared cluster. It is CDK only, with no app. It has its own pipeline (`<domain>-infra`), just like a project, and publishes what projects need to Parameter Store under `/domains/<domain>/…`. Projects never import it as code, so changing it doesn't redeploy them. A domain only creates it when it needs one.

### Where shared code goes

| Used by | Goes in |
|---|---|
| One project | A normal folder inside its `app/` |
| Several projects in one domain | `domains/<domain>/libs/` |
| Several domains | `libs/` |

### Dependency rules

- A project may use its own domain's libraries, the global ones and Launchway's libraries (`@launchway/*`).
- A domain library may use global libraries and Launchway's libraries.
- Launchway's packages may use only each other. Outside them, Launchway's tools (`nx`, `knowledge`, `repo-checks`, `release`, `create-launchway`) are run as commands, never depended on, and only platform uses the account setup and the pipelines (`@launchway/accounts`, `@launchway/pipelines`). The check applies these rules both to the packages as installed npm packages (a Launchway repository) and as projects (Launchway's own repository).
- Projects never import other projects, and domains never import other domains. The one exception is a domain's event contracts, `domains/<domain>/libs/contracts` (section 5, "Events between projects").

A small script (`@launchway/repo-checks`) checks these rules in CI by reading the Nx dependency graph, so they cover Python as well. Nx's free built-in rule only covers JavaScript and TypeScript, and needs ESLint or Oxlint.

## 4. Tooling

| | TypeScript | Python |
|---|---|---|
| Packages | pnpm workspace, versions in one catalog | uv workspace, one `uv.lock` |
| Lint and format | Biome | Ruff |
| Types | `tsc` | Pyright |
| Tests | Vitest | pytest |

**Nx** sits on top. It knows which projects depend on which, runs tasks only where needed, caches results and generates new projects.

Tests run once and exit, also in a terminal: the `test` targets Nx infers from each `vitest.config.ts` run `vitest run` (`"testMode": "run"` in `nx.json`), because plain `vitest` watches for changes whenever it has a terminal, and `pnpm test` and `pnpm check` would never finish. To re-run a project's tests on every change, run `pnpm exec vitest` in its folder (watch mode).

Configuration lives once, at the root. Two small files are still needed per package: a `tsconfig.json` that extends the base, and a `pyproject.toml` that lists dependencies.

Known limits:

- All Python projects share one lockfile, so they must agree on dependency versions.
- uv rejects a workspace pattern that matches a folder without a `pyproject.toml`. The generator therefore adds each Python project to the workspace by name.
- TypeScript 7 has no stable programmatic API yet and Nx needs one, so TypeScript 6 is installed next to it, as Nx documents.

## 5. Account setup

This is the base that must exist before any project can be deployed. It runs from a laptop because the pipelines can't create the accounts and permissions they depend on.

### Environments

The environments are an ordered list in `platform/config/environments.ts`. A change moves through them in that order. The CLI generates the list, and it can be edited later.

```ts
export const devops = { account: "111111111111", region: "us-east-1" };

export const environments = [
  { name: "staging", account: "222222222222", region: "us-east-1", cidr: "10.10.0.0/16",
    nat: "none", security: { waf: "off" /* … */ }, projectApis: { attachWaf: false, mapToDomain: false } },
  { name: "prod",    account: "333333333333", region: "us-east-1", cidr: "10.20.0.0/16",
    nat: "none", security: { waf: "off" /* … */ }, production: true, approvalBefore: true },
];
```

- **Each environment is its own AWS account.** The devops account is separate and always comes first.
- **Address ranges are assigned in order:** `10.10.0.0/16`, `10.20.0.0/16`, `10.30.0.0/16`, and so on. Each one can be changed.
- **Production is marked:** `production: true` on each environment that serves real users. Production always gets a manual approval before it deploys, and the patterns give its resources deletion protection and backups. It need not be last: an environment such as `dr` can come after it. When no environment is marked, the last one is production, as in repositories created before the field existed; then no environment named `prod` or `production` may come before the last one, and no earlier environment may have `approvalBefore` while the last one doesn't, so adding an environment after production can't silently move it. When one is marked, every environment named `prod` or `production` must be marked too ([decision 0011](decisions/0011-explicit-production.md)).
- **Other approvals:** `approvalBefore` adds a manual approval before any other environment. New repositories also write it on production, so production keeps its approval if `production` is ever removed by mistake.
- **Pipelines, the account setup and costs all follow this list.** A four-environment setup gets a four-stage pipeline and four VPCs. The CLI shows what each extra environment adds to the bill.
- **Adding an environment later** means adding it to the list, setting up its account (see "Setting up an account"), and merging. Every pipeline then gets the new stage. Removing one is the same in reverse, except that stacks already deployed there must be deleted separately.

**Finding AWS profiles**

Every account is mapped to an AWS profile, including devops. Commands that touch an account, such as `pnpm account:deploy staging` or `pnpm account:deploy devops`, find the right AWS profile on the machine by account ID. Profile names are never stored in the repository, because they differ on each person's machine.

1. **From `~/.aws/config` without calling AWS.** An IAM Identity Center profile has the account in `sso_account_id`, and a profile that assumes a role has it in its `role_arn`.
2. **Otherwise by asking AWS.** For profiles whose account can't be read from the file, the CLI calls `sts get-caller-identity`. If a sign-in has expired, it suggests `aws sso login --profile <name>`.
3. **When several profiles match one account,** the CLI asks once and remembers the choice in `.launchway/profiles.local.json`, which git ignores.

The CLI only reads profile settings. It never reads or writes credentials.

### What each account gets

The table shows the default environments, staging and prod. With another list, each environment gets what staging and prod get here.

| | devops | staging | prod |
|---|---|---|---|
| CDK bootstrap | Yes | Yes, trusts devops | Yes, trusts devops |
| Security baseline and budget alert (see "Security controls") | Yes | Yes | Yes |
| Optional security modules (see "Security controls") | As configured | As configured | As configured |
| VPC | No, nothing needs it yet | `10.10.0.0/16` | `10.20.0.0/16` |
| Shared event bus (see "Events between projects") | No | Yes | Yes |
| Custom domain for APIs, with its certificate (see "Entry points"), if a DNS domain was chosen | No | `api.staging.<company domain>` | `api.<company domain>` |
| Bucket for frontend files (see "Frontends and sites") | No | Yes | Yes |
| Shared Aurora cluster (see "SQL databases") | No | Once a domain needs it | Once a domain needs it |
| GitHub connection and role for GitHub Actions (the pipelines and their artifact buckets come from `platform/pipelines`) | Yes | No | No |

### Network

Each VPC spans three Availability Zones, with one subnet of each type per zone and one route table per subnet.

| Subnet | Size | Route to the internet | Use |
|---|---|---|---|
| Public | /24 (256 addresses) | Internet gateway | Load balancers |
| Private | /19 (8,192) | Out only, through NAT | Lambdas, containers |
| Isolated | /21 (2,048) | None | Databases |

- **A fourth zone is reserved from the start.** Without the reservation, adding a zone later moves existing subnets to new address ranges, which means replacing them.
- **A test locks the address plan**, so a CDK upgrade or a code change can't move subnets unnoticed. One known trap: CDK's `reservedAzs` option modifies the zone list it receives, so VPCs that share one list get shifted addresses. Each VPC must get its own copy.
- **S3 and DynamoDB use gateway endpoints.** They are free and keep that traffic off the NAT.

#### Controlling the NAT cost

NAT is a setting per account in `platform/config/environments.ts`, and **both accounts start at `none`**.

| NAT mode | Internet access from private subnets | Fixed cost per month* |
|---|---|---|
| `none` (starting point) | No | $0 |
| `single` | Yes, but lost if the NAT's zone fails | about $33 |
| `regional` | Yes, and survives a zone failure | about $99 with three zones in use |

\* At $0.045 per hour per zone, the US East (Ohio) price. Data processing is extra. A regional NAT is billed only for the zones it is active in.

- **`single` is one NAT in one zone**, shared by the private subnets of all three. Traffic from the other two zones crosses zones, at about $0.01 per GB each way on top of the NAT's own charge. `regional` runs in every zone that has workloads, so nothing crosses zones.
- **When NAT is needed:** `single` for staging, `regional` for prod once real traffic depends on it.
- **Switching modes is a one-line change and a redeploy.** It only touches the NAT and its routes, never the subnets. Moving from `single` to `regional` interrupts open connections and changes the public IP address.
- **Lambdas stay outside the VPC unless they need something private in it**, such as a database. Outside the VPC they have internet access without a NAT.
- **Turn NAT on when** something inside a private subnet must call the internet, or an AWS service other than S3 and DynamoDB. If it's only one or two AWS services, compare with interface endpoints first, which are also billed per hour and zone.
- **Every resource is tagged with its domain and project**, so costs can be split. Budget alerts warn about spending but don't stop it.

The setup publishes the VPC and subnet IDs to SSM Parameter Store under `/platform/network/…`. Projects read them during deployment, so the same build works in staging and prod.

The parameters every project reads, all `String` parameters, with lists separated by commas:

| Parameter | Published by |
|---|---|
| `/platform/network/vpc-id`, `/platform/network/private-subnet-ids`, `/platform/network/availability-zones` | The network stack |
| `/platform/events/bus-arn` | The event bus stack |
| `/platform/api/domain-name` | The API custom domain, if a DNS domain is set |
| `/platform/waf/api-acl-arn` | The `waf` module, if it's on |
| `/platform/alerts/topic-arn` | The alerts topic (SNS, no fixed cost). Pattern alarms notify it, so stacks with alarms can't deploy until it exists. It isn't encrypted, because CloudWatch alarms can't publish to a topic using the AWS-managed key, and a customer-managed key costs money |
| `/platform/frontends/bucket-name`, `/platform/frontends/bucket-arn` | The frontends bucket |
| `/platform/devops/github-connection-arn`, `/platform/devops/github-actions-role-arn` | The devops stack |

Account stacks are named `platform-<part>` (baseline, alerts, network, events, api, frontends, devops, and one per security module), each with termination protection. VPC flow logs are left out because they are billed per GB; they can become an optional module.

The account setup must also set API Gateway's account-level CloudWatch role. Without it, the first API deploy fails because access logs can't be written.

### Entry points

Each account has one public address, `api.<dnsDomain>`, where `dnsDomain` is the environment's domain, such as `staging.example.com` or `example.com` in prod. The account setup creates it as an API Gateway custom domain, with its certificate and DNS record, in a Route 53 hosted zone that already exists in that account ($0.50 a month; the setup never creates one).

- **Each domain owns a path prefix**: `/orders/…` belongs to the `orders` domain.
- **Each project behind that prefix has its own REST API**, and maps itself to a sub-path, such as `/orders` for `orders-api` or `/orders/invoices` for another project. API Gateway sends each request to the longest matching path, so projects don't need to coordinate an order. The pattern only accepts paths under the project's own domain.
- **There is no single API per domain** that every project adds routes to. All of an API's routes go live together in one deployment, so projects with separate pipelines would overwrite each other's changes.

**Why REST APIs rather than HTTP APIs**

- Only REST APIs support the following:
  - routing rules on a custom domain, which route by header, for example by API version;
  - AWS WAF, the web firewall;
  - usage plans and API keys;
  - request validation and caching;
  - private APIs;
  - AWS's new API Portal, which lists the organization's APIs.
- AWS keeps adding features to REST APIs. Since November 2026 they validate JWT tokens without a custom Lambda, which used to be a main reason to choose HTTP APIs.
- HTTP APIs cost less: $1.00 per million requests against $3.50 for REST. At low volume that's a few dollars. If a project with high traffic appears, it can be reconsidered for that project. HTTP APIs can still be mapped to the custom domain, but then the domain can't use routing rules.

**Where load balancers fit:** an Application Load Balancer is not an entry point, because it has a fixed monthly cost and needs the VPC. Containers sit behind an internal load balancer, which the project's REST API reaches privately through a VPC link (supported since November 2025). The public address stays the same.

A load balancer facing the internet directly is only for cases API Gateway can't handle: very large request bodies, long-lived connections beyond its time limits, or gRPC. Those are decided when they appear.

**Calls between domains:** events are preferred (next subsection). When one domain must call another directly, it goes through the same public address, authorized with IAM or a JWT token, never through the other domain's resources.

### Frontends and sites

- **A frontend** is a project in a domain, such as `domains/orders/projects/orders-web`. Its pipeline builds static files and uploads them to the account's shared bucket under `<domain>/<frontend>/`. It doesn't know which sites use it.
- **A site** is what one group of users sees: an address, a login, a menu, and a list of frontends with their paths. It lives in `sites/<site>/`, has only CDK and a settings file, and gets its own pipeline. It sits outside `domains/` because it combines frontends from several domains.

| Site | Address | Frontends |
|---|---|---|
| backoffice | `backoffice.<company domain>` | `/orders` → orders-web, `/billing` → billing-web |
| partners | `partners.<company domain>` | `/orders` → orders-web, on its own |

**How a site plugs in its frontends**

1. **Routing.** The site's CloudFront distribution reads from the shared bucket. A small CloudFront function, generated from the site's list, does two things for each request:
   - It maps the path to the frontend's folder: `/orders/…` reads from `orders/orders-web/…`.
   - It serves that frontend's `index.html` for page addresses, so links like `/orders/123` work.
2. **Look and feel.** Every frontend uses the shared layout from `libs/ts/ui`, with the same header, menu and styles. The layout builds the menu from the site's settings file, so each site shows its own menu around the same frontend.
3. **Site settings.** Each site serves `/site.json`, which holds its login provider, API address and menu. Frontends read it at runtime through a shared library, never at build time. That's why one build works in every site.

**Rules**

- **A frontend keeps the same path in every site**, because the path is fixed at build time. A site's root `/` can redirect to its main frontend.
- **Updates show up without redeploying any site.** `index.html` is never cached, and the other files have content-based names and are cached forever.
  - A frontend uploads its new files first and `index.html` last.
  - Old files are kept for a while, so users who still have the previous version open don't break.
- **Moving to another frontend is a normal page load.** A frontend can't show part of another frontend inside its own page. If that's ever needed, it can be added later with module federation or web components, without changing the hosting.
- **The bucket is private.** Its policy lets any CloudFront distribution in the account read it, so adding a site doesn't change the bucket.
- **APIs accept sign-ins from every site** allowed to call them.

**Framework:** Vite and React, with the same framework for every frontend so the shared layout, the template and the tests work everywhere. Next.js was considered too. Its static mode can't serve addresses that are unknown at build time, such as `/orders/123`, and running it with a server would need a server for each frontend.

### Events between projects

Each of staging and prod gets one shared event bus, named `platform`. It uses EventBridge's new bus type, the custom event bus launched in September 2026 (the older one is now called "classic"). It's available in `us-east-1`.

- **Why the new bus:**
  - Each consumer manages its own subscription as one resource, which includes the filter, target, retries and dead-letter queue.
  - Events are kept for a number of days, so a consumer can replay from a point in time.
  - It also offers ordered delivery and duplicate removal when a case needs them.
  - It has no fixed cost. Small events cost about $0.46 per million delivered to one consumer, compared with $1.00 per million on the classic bus.
- **What the account setup creates:** the bus, keeping events for the included default of 24 hours. Keeping them longer, for example 7 days for replays, is an option with a small storage cost, with its ARN published at `/platform/events/bus-arn`. The bus belongs to the platform, not to any project, so projects can be deployed in any order.
- **Publishing:** a project needs `events:PutEvents` on the bus. The pattern library adds a helper to grant it. `source` is `<domain>.<project>` and `detail-type` is the event name, such as `orders.orders-api` / `OrderCreated`. The grant only allows the project's own `source`, so no project can publish another's events.
- **Subscribing:** each consumer creates its subscriptions in its own stack. A producer never knows who listens.
- **Contracts:** an event's JSON Schema lives in its domain's `libs/contracts`. Other domains may import these contract libraries, and only these. This is the one exception to the dependency rules.
- **Across accounts:** not needed for now, because staging and prod each have their own bus. If it is needed later, the new bus can be shared with other accounts in the organization through AWS RAM.
- **What stays on the default bus:** AWS's own events, such as S3 or EC2 changes. Scheduled jobs use EventBridge Scheduler.

Things to know:

- **CDK only has low-level classes for this bus** (`CfnEventBus`, `CfnSubscriber` in `aws-cdk-lib/aws-eventsv2`, version 2.279.0), so the pattern library wraps them.
- **To confirm on the first staging deploy**, because the documentation doesn't settle them: which filter scope holds `source` and `detail-type` (`DATA` for now); whether the dead-letter queue needs the role permission, the queue policy or both (both for now); and the Lambda invocation type (`REQUEST_RESPONSE`, as in AWS's example).
- **Consumers must handle the same event twice.** A new subscription starts from the events the bus still keeps, and deliveries can be retried.
- **Changing a subscription's name, target or delivery type replaces it**, and AWS deletes the old one before creating the new one. Events published in between are missed, unless the new subscription starts from a point in time. The pattern starts it that way.
- **Not yet confirmed in the docs:** the name of the SDK client in each language, and the field for the duplicate-removal key. Both still need checking.

### SQL databases

**The model**

| Aurora concept | Belongs to | Rule |
|---|---|---|
| Cluster | The platform (shared) or one domain (its own) | A domain's projects all use the same cluster |
| Database | One domain | Projects can't reach another domain's database at all: PostgreSQL can't query across databases |
| Schema | One project, the owner | Other projects in the same domain can use it if they declare it |
| Database user | One project | Has only the access its project declared |

A domain uses either the shared cluster or its own cluster, and the rules are the same in both. Moving a domain to its own cluster later means moving data, not rewriting the projects.

| | Shared cluster (default) | Domain's own cluster |
|---|---|---|
| Created by | Account setup, once per account, when the first domain needs it | The domain's infrastructure (section 3) |
| Good for | Small and medium domains | Heavy load, its own engine version or maintenance window, sensitive data, separate costs |

Both use Aurora PostgreSQL Serverless v2 in the isolated subnets, with the Data API turned on.

Shared-cluster trade-offs: domains compete for capacity, upgrades and maintenance happen at the same time for all of them, and costs can't be split by tag. When one of these starts to hurt, that domain moves to its own cluster.

**Cost:** compute is $0.12 per ACU-hour in `us-east-1`, plus storage at $0.10 per GB-month.

- Staging pauses itself after 30 minutes without use, so it costs little more than storage. The first query after a pause waits about 15 seconds.
- Prod stays at 0.5 ACU or more, so it never pauses: about $44 a month.
- Pausing doesn't work with RDS Proxy.

**Who creates what**

1. **The domain's infrastructure** chooses the cluster, the shared one or its own, and creates the domain's database in it. It publishes where that database is to Parameter Store under `/domains/<domain>/sql/…`.
2. **The owning project** declares its schema. Its deploy creates the schema and the project's database users, then runs its migrations. Its migration files live in the project, so a schema change and the code that needs it ship in the same pipeline, migrations first.
3. **Another project in the same domain** declares that it uses the schema, read-only or read-write. Its deploy grants its own database user that access.

The commands that create databases, schemas, users and permissions run in one platform function per cluster. It is the only thing that holds the cluster's admin password, and projects never see it. Projects ask it for these changes through a CloudFormation custom resource. It refuses any permission that crosses domains.

**How access is granted inside PostgreSQL**

For a schema `orders_api` owned by project `orders-api` in domain `orders`:

| PostgreSQL role | Can do |
|---|---|
| `orders__orders_api__migrator` | Owns the schema and its tables. Only the owner's migrations use it |
| `orders_api__read` | `SELECT` on every table in the schema |
| `orders_api__write` | `SELECT`, `INSERT`, `UPDATE`, `DELETE` on every table in the schema |
| `orders__orders_api` | The owner's app. Is a member of `orders_api__write` |
| `orders__invoice_worker` | Another project's app. Is a member of `orders_api__read` because it declared read access |

- When the schema is created, the platform function sets default privileges so that tables created later by the migrator are covered by the two group roles automatically. Granting access is then a single `GRANT orders_api__read TO orders__invoice_worker`, and removing the declaration revokes it.
- `CONNECT` on a domain's database is revoked from everyone and granted only to that domain's users.
- Only the owner's migrator can change the schema's structure.
- A project that uses another's schema depends on its tables the way it would depend on an API. The owner keeps changes compatible (see the migration rules).
- If the user declares access before the owner has created the schema, its deploy fails with a clear message. Deploying the owner first fixes it.

In CDK it looks like this (sketch):

```ts
// orders-api/infra: owns the schema
const db = DomainDatabase.fromDomain(this, "orders");
const schema = db.ownSchema("orders_api", { migrations: "../migrations" });
schema.grantReadWrite(apiFunction);

// invoice-worker/infra: uses it
const db = DomainDatabase.fromDomain(this, "orders");
db.schema("orders_api").grantRead(workerFunction);
```

`fromDomain` only accepts the project's own domain, so a cross-domain reference fails when the stack is built, before anything is deployed. Each `grant…` also gives the function IAM permission to call the Data API with its project's secret only.

**What the devops account needs:** nothing beyond what it already has. The pipeline deploys the stack the same way as any other, through the deploy role the target account trusts. CloudFormation then runs the migrations inside the target account.

- A deploy-time Lambda function (a CDK "trigger") runs the migrations. Its code contains the migration files, so it runs whenever they change. If a migration fails, the deploy fails and the pipeline stops before prod.
- The function calls the database through the RDS Data API, over HTTPS with IAM permissions, so it needs neither the VPC nor a NAT.
- devops has no network path to any database and never holds database passwords.
- The migration logs stay in the target account.

The alternative, running migrations from a build in devops, would need a network connection from devops into staging and prod, or a build server in each VPC with a NAT or several paid endpoints. It would also give devops the database passwords.

**Rules for migrations**

- **Forward only, and compatible with the code already running**, including other projects that use the schema. A breaking change is split into steps: add the new structure first, ship the code that uses it, then remove the old structure in a later migration.
- **Each file runs in its own transaction**, and the runner records it in `<schema>.schema_migrations`. If the deploy fails, CloudFormation rolls back the stack, but it doesn't undo migrations that already ran.
- **Plain SQL files, one statement per marked block.** The Data API runs one statement per call, so the runner splits files on `--> statement-breakpoint`, the same marker Drizzle uses. Tools like Drizzle can generate the files, but nobody has to use them.
- **Limits:** a statement taking more than 45 seconds needs `continueAfterTimeout`, which the runner sets for DDL. One deploy can run migrations for about 15 minutes in total. Longer jobs, such as large backfills, need another runner, to be added when a case appears.
- **Retries:** the first call to a paused cluster fails and must be retried while the cluster resumes. The runner does this.

**Apps reaching the database**

- **Lambdas outside the VPC** use the Data API with their project's credentials. This needs no VPC and no NAT, and costs $0.35 per million requests.
- **Containers or high-traffic Lambdas** connect directly from inside the VPC. They need a way to read their credentials: a Secrets Manager endpoint, a NAT, or IAM database authentication. This is decided when the first case appears.

**Credentials**

- The cluster's admin password is managed by RDS, which rotates it with no Lambda in the VPC.
- Each project's database users have their own secrets, readable only by that project. They aren't rotated in the first version.

### Security controls

Security in the accounts has two parts: a small baseline that is always on, and optional modules that can be turned on at any time.

```
platform/accounts/
  baseline.ts     ← every account
  network.ts      ← staging and prod
  devops.ts       ← devops only
  security/       ← optional modules, one stack each: waf.ts, cloudtrail.ts, guardduty.ts…
```

**Always-on baseline** (the `Baseline` stack). These settings are free or almost free, and can't be fixed after the fact:

| Setting | How it's set |
|---|---|
| Block public S3 access for the whole account | No CloudFormation resource exists, so a step in the stack calls `PutPublicAccessBlock` during the deploy |
| Encrypt new disks by default | Same approach, calling `EnableEbsEncryptionByDefault` |
| Block public sharing of disk snapshots | `CfnSnapshotBlockPublicAccess` |
| IAM Access Analyzer, reporting anything shared outside the account | `CfnAnalyzer` |
| Budget alert | `CfnBudget` |

Three more baseline rules are enforced outside the stack:

- **No IAM users or access keys.** A CI check fails the build if any template creates one. People sign in through IAM Identity Center, which is set up once by hand in the Organizations management account.
- **GitHub uses OIDC**, through a role in devops that only the repository's `main` branch can assume.
- **The patterns' secure defaults** (section 7) are code, not infrastructure.

**Optional modules.** Each module has a switch per environment in `platform/config/environments.ts`, next to the NAT mode:

```ts
security: { waf: "off", cloudTrail: false, guardDuty: false, securityHub: false, inspector: false, orgPolicies: false }
```

| Module | What it adds |
|---|---|
| `waf` (`off`, `standard` or `strict`) | One shared set of rules per account for the APIs, and one on each site's CloudFront distribution. It uses AWS's managed rules for common attacks, known bad inputs and IP addresses with a bad reputation, plus a rate limit per IP address. Bot Control and blocking by country are extra options. In `standard`, the rules for large bodies and a missing user agent only count, so normal API calls aren't blocked. Blocked requests are logged |
| `cloudTrail` | A trail for every region, written to a private, encrypted bucket that blocks deletes. Without a trail, AWS still keeps 90 days of management events that can be searched in the console. The trail adds longer storage and, if wanted, logs of reads and writes on data |
| `guardDuty` | Threat detection, base protection only. Its extra paid plans (S3, EKS, malware, RDS, Lambda, runtime monitoring, AI Protection, AI Analyst) are off until asked for. GuardDuty only sends updates on a finding every six hours |
| `securityHub` | Checks the accounts against AWS's security best-practices standard. It needs AWS Config, which records only the resource types that matter, to keep costs down |
| `inspector` | Scans Lambda code and container images for known vulnerabilities |
| `orgPolicies` | Organization policies that nobody in the accounts can override: no root user, no IAM users or access keys, logging and detection can't be turned off, only the regions in use, and data reachable only from inside the organization. These live in the Organizations management account, so this module has its own step, also run from a laptop |

- **Turning a module on or off** is a pull request that changes the switch, then `pnpm account:deploy <environment>`. A person runs the deploy. Agents can propose the change, but they never deploy.
- **Each module is its own stack,** so changing one never touches the VPC or other core resources.
- **WAF reaches every API without per-project work, in two pull requests.** The first turns on `security.waf`, and a person runs `pnpm account:deploy` to create the rules. The second turns on `projectApis.attachWaf`; every project depends on `environments.ts`, so that starts every project's pipeline, and each API attaches itself. Turning it off goes in reverse. The custom domain works the same way: `dnsDomain` first, then `projectApis.mapToDomain`. One step would break every project's deploy, because projects would look for rules or a domain that don't exist yet.
- **Turning a module off** keeps its stack running and billing until a person removes it. `pnpm account:deploy` lists such stacks and prints the removal steps; it never deletes anything itself.
- **Alerts:** HIGH and CRITICAL findings from GuardDuty, Security Hub and Inspector reach the alerts topic through rules on the default bus, which sends them to an email address (a Slack channel later, chosen in the CLI).
- **Cost:**
  - WAF on APIs: from February 1, 2027, about $7.30 a month for each protected API, plus $0.60 per million requests. If that grows with the number of projects, CloudFront goes in front of the API address so WAF is paid for once.
  - WAF on sites: included in CloudFront's flat-rate plans. The free plan covers up to 1 million requests a month.
  - GuardDuty, Security Hub and Inspector cost roughly tens of dollars a month for small accounts, and each has a free trial.

**Known limit:** without a separate security account, CloudTrail logs stay in the account they describe. Someone with full admin rights there could remove the protection and delete them. A `security` account can be added later to close that gap.

### What costs money

**Rule:** nothing that costs extra is forced on anyone.

- Anything with a **fixed monthly cost** is off by default. It's only turned on after asking, with the estimated cost shown.
- Costs that **grow with usage** are listed before anything is deployed.

This applies to the CLI, the generators, the account setup and agents alike.

| Item | Cost (us-east-1) | How it's handled |
|---|---|---|
| Security baseline: public access blocks, default disk encryption, external-access analyzer | Free | Always on |
| Budget alert | Free for the first two budgets per account | Always on |
| VPC, subnets, S3 and DynamoDB gateway endpoints | Free | Always on in staging and prod |
| Encryption in the patterns | Free, using AWS-managed keys | Default. Customer-managed KMS keys cost $1 a month each, and are an option |
| Event bus | Usage only, no fixed cost. Keeping events past 24 hours adds storage | Default 24 hours. Longer is asked |
| Pipelines (devops) | CodePipeline about $0.002 per action-minute, with 100 free minutes a month, plus CodeBuild ARM small at $0.0034 a minute and artifact storage. No KMS key: deploys run in devops and assume roles in each account, so artifacts never leave devops | Core to the design. Listed by the CLI before the devops account is set up |
| Lambda, API Gateway, CloudFront, S3, logs | Usage only | Listed. Log retention is limited by default |
| CloudWatch alarms in the patterns | $0.10 a month each, after the first 10 | Listed. A project can turn a pattern's alarms off |
| NAT | About $33 a month for `single`, $99 for `regional` | `none` by default. Asked |
| DNS hosted zone and custom domains | $0.50 a month per hosted zone. Certificates are free | Asked, because it needs a domain anyway |
| Aurora | About $44 a month in prod (0.5 ACU minimum). Staging pauses itself and pays mostly for storage | Created only when a domain first needs SQL. The generator shows the cost and asks |
| Secrets Manager | $0.40 a month per secret | Listed when a database is added |
| WAF, CloudTrail trail, GuardDuty, Security Hub, Inspector | See "Security controls" | Off by default. Asked |
| Feature flags (AppConfig) | Usage only: $0.0000002 per request, $0.0008 per configuration received | Listed when the flags are set up |
| GitHub Secret Protection and CodeQL on private repositories | About $19 per active committer per month | Asked. gitleaks is the free default |

The figures were checked in December 2026 and will change. The CLI shows them as estimates, with a link to each AWS pricing page.

### Setting up an account

1. Create the account in AWS Organizations, and give yourself admin access. This step is manual.
2. Add the account to `platform/config/environments.ts`.
3. Run `pnpm account:bootstrap staging`. This prepares CDK with termination protection, and lets devops deploy and look things up there. Deploys run with `AdministratorAccess`, CDK's default, because projects create many kinds of resources; a permissions boundary is planned hardening.
4. Run `pnpm account:deploy staging`. It refuses placeholder values (example emails and account IDs), shows the changes, the stacks and the fixed-cost switches, and asks for confirmation first.
5. Confirm the alerts email that SNS sends. In devops, also approve the GitHub connection in the console and install the AWS app on GitHub.

The devops account goes first, and needs two more steps: approving the GitHub connection in the AWS console, which AWS requires to be done by hand, and deploying `platform/pipelines` once. After that, the pipelines app updates itself.

The repository goes on GitHub before the first account (`pnpm github:setup`, section 10): the commands run only on a `main` equal to `origin/main`, and the devops account's role and connection trust that repository. A new repository's `NEXT-STEPS.md` lists these steps with its own accounts.

### Keeping laptop deployments safe

- The command finds the profile by account ID (from `~/.aws/config`, or by asking AWS only when no profile names the account; `--profile` overrides), and stops if the credentials don't match the target account.
- It stops unless the working tree is clean, on `main` and equal to `origin/main` after a fetch. `--allow-dirty` is the emergency escape, with a warning.
- The diff and the deploy use the same synthesized output, and every stack must target that account. `--yes` skips the command's own question, never CDK's approval for changes that widen access.
- Stacks have termination protection on.
- Changes go through a pull request first.

## 6. Pipelines

### Deciding what to deploy

1. A change is merged to `main`.
2. A GitHub Action (`.github/workflows/deploy.yml`) asks Nx which deploy units are affected between the previous `main` commit and the new one. This includes projects that use a changed library.
3. It starts only those pipelines, pinned to that exact commit.

CodePipeline's own path filters are not used. They don't follow dependencies between projects, allow only 8 include patterns, and check only the first 100 changed files.

Nx can't tell which Python projects are affected by a change in `uv.lock`. The Action covers this by comparing each project's exported dependencies before and after the change.

Details (`packages/release`, also `pnpm release:affected`):
- **The base** is the commit of the last successful deploy run, so a push whose run GitHub dropped from the queue is still covered. Every unit is affected when there is no usable base.
- **The pipelines first:** when `platform/pipelines` is affected or a unit is added or removed, the Action runs `platform-pipelines` first and waits for its devops stage. Updating a pipeline ends the runs it had in progress, even one waiting for prod approval, so the Action then starts those again at the new commit, along with the affected units.
- **A domain's infrastructure before its projects:** when one merge affects both, the Action starts the domain's infrastructure first and starts the domain's projects once it has reached the first environment (at most 30 minutes). Other domains don't wait.
- **Only reviewed code runs with AWS access:** the workflow always runs `main`'s own code. A commit given by hand to a manual run is treated as data: it must be a full commit ID that is already on `main`, which a plain shell step checks before anything is installed. All the waiting in one run shares the GitHub role's one-hour session.
- **Placeholders:** while `platform/config` still holds example values, the Action skips and says so in its summary.
- **Access:** the GitHub role can only start and read pipelines in devops. A file that is an input of every project, such as `biome.json` or `.node-version`, starts every pipeline.

### Stages

```
Source → Build → staging → prod        (one stage per environment, in order)
                            └ Prepare → Approve → Deploy   (in an environment that needs approval)
```

- **Build** runs lint, type checks and tests for the unit and everything it depends on, then generates the CloudFormation templates and packaged code for every environment and runs the template checks. This happens once, and the result is what gets deployed everywhere.
- **Each environment stage** deploys that result with the repository's own pinned `aws-cdk` CLI, running in CodeBuild in devops. It assumes the CDK bootstrap roles of that environment's account, and only that account's: the staging deploy can't reach prod. Artifacts never leave devops, so no KMS key is needed.
- **Approval, from the terminal:** production, and any environment with `approvalBefore`, has three actions in its stage: `Prepare` creates that environment's CloudFormation change sets (named after the pipeline execution) without running them, `Approve` waits for a person, and `Deploy` runs exactly those change sets. Keeping them in one stage means no newer run can touch those stacks in between. `Prepare` works through a change-set role in the environment's account (`platform-change-sets`, from `platform/accounts`), which can create and read change sets but is denied running them or creating, updating or deleting stacks, so nothing changes in the environment before the approval; only `Deploy` holds the CDK deploy role. Change sets are named `launchway-<execution id>-<Prepare build number>` and never replaced; `Deploy` executes each one by the ID `Prepare` recorded and refuses any other, so what runs is what was summarized. Pipelines stop before an approval environment until its account has that role (`accountSetupVersion` in `platform/config`). Decision record 0004. A deploy that fails after approval is retried with "Retry all actions", which prepares and asks again. A person approves with `pnpm release:approve [<commit>]`, from an interactive terminal, with only the devops profile: it lists every pipeline waiting for that commit, shows the prepared changes (replacements and removals highlighted), asks, and records the approval under the person's AWS identity. The deploy then executes those change sets, so what was approved is what is deployed. There is no approval email; failure alerts still go to the alerts topic. Agents never approve prod on their own.
- **Environments that don't exist yet:** a pipeline stops before the first environment whose account ID in `platform/config` is still a placeholder (111…, 222…, 333…). Such an ID may be someone else's real account, so no pipeline holds a role that could reach it, and a change never skips a missing environment to reach a later one. While prod is a placeholder, pipelines end at staging with no approval; filling in prod's account adds the `prod` stage, with its approval, when the `platform-pipelines` pipeline next runs.
- **One run at a time:** pipelines use CodePipeline's SUPERSEDED mode, so a newer run replaces an older one between stages. A run waiting at an approval is not replaced, though: the newer run waits until the approval is approved, rejected or times out after seven days. Rejecting an old approval lets the newer change through.
- **Failure alerts:** a failed source, build or deploy action notifies the alerts topic. Rejected approvals and runs ended by a pipeline update don't.

**What a pipeline is made of** (`platform/pipelines`, deployed to devops): one stack per deploy unit, `pipeline-<unit>`, holding a V2 pipeline named after the unit, its CodeBuild projects (ARM, small) and roles, and its own artifact bucket (artifacts expire after 30 days), so one unit's build can never change another pipeline's artifacts. The source is the GitHub connection with no trigger of its own: only the GitHub Action starts runs, pinned to a commit.

**Deploy units** are found by folder: `domains/<d>/projects/<p>/infra`, `domains/<d>/infra`, `sites/<s>` and `platform/pipelines` itself (`findDeployUnits()` in `packages/platform-shared`). The pipeline's name is the unit's Nx project name, such as `orders-api-infra`. `platform/accounts` has no pipeline: a person deploys it. Adding or removing a stage for all projects means editing `platform/config/environments.ts`. Stacks already deployed to a removed stage must be deleted separately, and so must the `pipeline-<unit>` stack of a removed unit (`pnpm account:deploy devops` lists them).

**The pipelines update themselves.** `pnpm account:deploy devops` deploys them the first time, after the devops account stacks. After that, the `platform-pipelines` pipeline (Source → Build → devops) redeploys them. The GitHub Action runs it first, and waits for it, whenever `platform/pipelines` changes or a unit is added or removed.

**A new pipeline runs once by itself.** CodePipeline always starts a run when it creates a pipeline, on `main`'s latest commit, and this can't be turned off. So a new unit's first deploy to staging can come from that run. These runs start together and in no order, so a project that reads what its domain's `infra/` publishes (the feature-flag IDs, for example) can fail when its domain infra is new too: CloudFormation reports `Unable to fetch parameters [...] from parameter store`. Once the domain infra pipeline has succeeded, retry the failed stage (CodePipeline console, **Retry**). This is expected when a new domain and its first projects arrive in one merge; later merges are ordered by the GitHub Action (domain infra first).

**Cost:** none fixed. CodePipeline V2 charges $0.002 per action-minute and CodeBuild ARM small $0.0034 a minute, each with 100 free minutes a month; manual approvals are free. A typical run (10-minute build, 3-minute staging deploy) costs about $0.07, and a prod deploy about $0.02 more.

### Security

Whoever controls the devops account can deploy anything to prod. So:

- Few people get access to devops.
- GitHub can only start pipelines. It has no access to staging or prod.
- `main` requires a reviewed pull request.
- **Checks on every pull request**, all free:
  - secret scanning with gitleaks, as a required check;
  - CodeQL, if the repository has GitHub's paid security add-on;
  - vulnerability alerts for dependencies, with Renovate keeping them up to date;
  - `cdk-nag`, and a check that no template creates IAM users or access keys;
  - Claude Code's `/security-review`.
- **Secret scanning happens in three places:**
  - **On the laptop:** a git pre-commit hook in `lefthook.yml` runs gitleaks on staged changes for people and agents alike. It blocks the commit, so the secret never enters history.
  - **On every pull request:** gitleaks runs as a required check, which catches anyone who skipped the hook.
  - **On every push:** GitHub's own secret scanning blocks known secret formats and checks the full history. It's free for public repositories. Private repositories need GitHub Secret Protection, about $19 per active committer per month.

  It doesn't run in CodePipeline, because by the time a pipeline runs, the commit is already in `main`. If a secret leaks anyway, it's rotated: removing it from git history isn't enough.
- **Supply chain:**
  - pnpm waits a minimum time before installing a newly published package version, and blocks install scripts unless a package is explicitly allowed;
  - `pnpm check:lockfiles` fails when a package in `pnpm-lock.yaml` doesn't come from the npm registry with an integrity hash (a git repository, another host, a local file or folder), when `.npmrc` or `pnpm-workspace.yaml` points pnpm at another registry, when a package in `uv.lock` doesn't come from PyPI with hashed files on files.pythonhosted.org or from a folder of the repository (it reads `uv.lock` with Python's `tomllib`, through uv), and when a workspace package takes the name of a package installed from a registry (`@launchway/*`, a catalog entry, a package in the lockfile), which pnpm could install in its place. Another source is a decision for the platform owners;
  - GitHub Actions are pinned to exact commits;
  - Launchway's packages are published from CI with npm provenance.
- **`CODEOWNERS`** requires review from the platform owners for changes to IAM, WAF, the network, `platform/` and `environments.ts`.

### Changes that span several projects

**The rule:** there is no coordinated release. Each change is made safe to deploy in any order, and a feature flag turns the feature on once every piece is live.

**Order of changes**

```
database → backend → frontend
domain that provides an API or event → domains that use it
```

- **Inside one project,** migrations run before the new code in the same pipeline, so the order is automatic.
- **Across projects and domains,** the provider adds things without breaking anything, such as a new field, endpoint or event. Consumers start using them in a later change.
- **Removing something happens last,** once nothing uses it.

**Feature flags**

- **Where they live:** each domain has one AWS AppConfig application, created by the domain's own infrastructure (`domains/<domain>/infra`, deployed by its own pipeline). Its flags and their value in each environment are in `domains/<domain>/infra/flags.json`.
- **Turning a flag on or off** is a pull request that changes that file. The domain-infra pipeline then deploys only the new AppConfig configuration, all at once with no bake time, and prod goes through the pipeline's approval. Changes made in the AppConfig console are replaced by the next deployment, so they're never used.
- **Reading them:** a function's infrastructure calls `DomainFlags.fromDomain(stack, "<its domain>").grantRead(fn)`, which only accepts its own domain and grants read access to that one configuration. The code calls `isEnabled("<flag>")` from `@launchway/flags` (TypeScript) or `is_enabled("<flag>")` from `launchway_flags` (Python). The readers keep the flags between invocations and see a change within about a minute. If AppConfig can't be reached or is slow, they give up after 2.5 seconds and answer with the last value they saw, or off, so a flag never makes a request time out. Frontends get flags through their domain's API.
- **Order:** each piece is deployed with the flag off. Once every piece is in staging (`pnpm release:status` shows it), the flag is turned on there and the feature is tested. Once every piece is in prod, the flag is turned on in prod.
- **Rollback:** turning a flag off is the rollback, with no code redeploy. It still goes through the domain-infra pipeline: a build of a few minutes, then staging, then the prod approval. Functions see the change within about a minute of its deploy. A flag change waits behind an older domain-infra run that is waiting for prod approval: reject that approval to let the rollback through.
- **Deploy order:** a project that reads flags needs its domain's infrastructure deployed to that environment first, or its deploy fails because the domain's AppConfig parameters are missing. When one merge changes both, the deploy workflow orders them (see "Deciding what to deploy"). Otherwise, deploy the domain's infrastructure first, then rerun the project's pipeline.
- **Cost:** none fixed. AppConfig charges $0.0000002 per request and $0.0008 per configuration received.
- **Example:** a flag `order-item-count` in `orders` that adds `itemCount` to `GET /orders/{orderId}`, on in staging and off in prod, is `"order-item-count": { "description": "…", "environments": { "staging": true, "prod": false } }` under `flags` in `domains/orders/infra/flags.json`.

**Checks in CI**

- A pull request fails if it changes an API definition (OpenAPI) or an event schema in a way that breaks existing consumers. The comparison is against `main`.
- A `CODEOWNERS` file requires the owning domain to approve changes to its contracts.

**Pull requests:** one pull request starts the pipelines of every project it changes, all at once and in no set order. When the order matters, the steps go in separate pull requests, merged one after the other.

**Release status:** `pnpm release:status [<sha>]` shows which environment each pipeline started for a commit has reached, including runs for later commits that contain it, and ends with the environment every one of them has reached, so it's clear where a flag can be turned on. It only reads from the devops account.

**Example: "orders shows the invoice status"**

| Step | What happens | Domain |
|---|---|---|
| 1 | Adds an `invoice_status` column and exposes it in its API, without breaking anything | billing |
| 2 | The orders backend reads it, behind the `invoice-status` flag | orders |
| 3 | The orders frontend shows it, behind the same flag | orders |
| 4 | The flag is turned on in staging and tested, then turned on in prod | — |

**Rejected option:** one pipeline that deploys every piece in order. It ties the domains' pipelines together, so one failure blocks everyone, and projects can no longer deploy independently.

## 7. Shared patterns

`packages/cdk-patterns` starts with these patterns:

- **`QueueWorker`**: SQS queue, Lambda and dead-letter queue, with encryption, log retention and an alarm when a message reaches the dead-letter queue.
- **`VpcLambda`**: a Lambda in the account's private subnets, with its own security group.
- **`EventSubscription`**: a subscription to the shared bus, with a filter, a target (a queue or a Lambda), retries, a dead-letter queue, an alarm and the role EventBridge uses to deliver. It also provides `grantPublish()` for producers.
- **`DomainFlags`**: a domain's feature flags in AppConfig, created from `flags.json` by the domain's infrastructure, and `fromDomain(...).grantRead(fn)` for functions in the same domain (section 6, "Feature flags").
- **`DomainDatabase`**: a domain's database in the shared cluster or its own cluster, project schemas with their migration runner, and read or read-write access for other projects in the domain. It is built when a domain first needs SQL.

Two helpers, `nodeCode()` and `pythonCode()`, package the code locally, without Docker. The Python one bundles shared libraries as real copies: by default uv only links them, and the Lambda would fail when importing them. Both bundles are reproducible: their asset hash depends only on the code and the lockfile, never on the checkout folder (CodeBuild uses a new one for every run), so a pipeline run that changes no code doesn't update the function. The Python one therefore leaves out console scripts (`bin/`) and install metadata that carry local paths or timestamps.

`launchwayApp()` creates one stack per environment, named `<domain>-<project>-<environment>` (`launchwayDomainApp()` does the same for a domain's own infrastructure: `<domain>-infra-<environment>`), and tags every resource with its domain, project and environment. It also runs `cdk-nag` (the AWS Solutions rules plus Launchway's own: no customer-managed keys, no IAM users, ARM Lambdas) as a CDK validation plugin, so errors fail synthesis. Suppressing a rule is only possible through `suppress(construct, ruleId, reason)`, which requires a written reason of at least 20 characters and a specific construct, never a whole stack. Synthesis fails on any suppression written another way.

Other defaults: prod also retains queues and `TableV2` tables; every pattern alarm notifies the alerts topic; an API's `basePath` is required and `check:templates` rejects two APIs with the same one in an environment; API Gateway's own error responses carry CORS headers (with several allowed sites they echo the request's origin, which exposes only API Gateway's error text); handlers add CORS headers with `corsHeaders()` from `@launchway/common`. The CORS preflight allows every header a route requires. Every stack must be built with `launchwayApp()` (or `addChecks(app)` for apps that aren't projects, such as account setup), never inside a nested CDK `Stage`: it marks each template, and `check:templates` rejects templates without the mark, so `cdk-nag` can't be skipped. The suppression check runs alongside `cdk-nag`, so a suppression added late in synthesis is still caught.

**Secure defaults in every pattern:**
- An API requires authentication unless it's marked public with a written reason. Request bodies are validated against their schemas, CORS only allows the account's own sites, and the API attaches itself to the account's WAF rules when `projectApis.attachWaf` is on.
- Sites send standard security headers, such as HSTS and a content security policy.
- Data is encrypted, permissions come only from `grant…` methods, and prod resources get deletion protection and backups.
- Secrets live only in Secrets Manager, and personal data is removed from logs. One deliberate exception: API access logs keep the caller's IP address, which is needed to investigate abuse. They are kept for one month (this favours security over privacy).

A pattern is added once a use case has been proven in a project. Because a change here affects every project that uses it, each pattern has its own tests.

## 8. The example

A new repository starts without domains. `npx create-launchway --example` (question 10 in section 10) adds an example domain, `orders`, with the generators, as these commands would:

```bash
pnpm new domain orders
pnpm new event orders OrderCreated --producer orders-api
pnpm new project orders orders-api --kind api --lang ts
pnpm new project orders invoice-worker --kind worker --lang python --event OrderCreated
```

```
orders-api (TypeScript)                     invoice-worker (Python)
REST API at /orders/orders-api → Lambda
OrderCreated ──→ shared bus → subscription → SQS → Lambda
                                              └→ dead-letter queue
```

- TypeScript and Python can't share code directly. The domain library `orders/libs/contracts` defines `OrderCreated` once as JSON Schema, generates types for both, and names `orders-api` as its producer.
- `orders-api` is a REST API under the domain's path prefix, with one authenticated `GET /health` route. To publish the event, its infrastructure grants its function `PlatformBus.of(stack).grantPublish(fn)`.
- `invoice-worker` subscribes to `OrderCreated` in its own stack with `EventSubscription`, which delivers to its `QueueWorker` queue, with a dead-letter queue.
- The two projects share only the event, through the account's shared bus, so they can be deployed in any order.
- They are starting points: the API has its health route and the worker a handler to fill in.

Each project gets its own pipeline, and a change starts only the pipelines it affects:

| Change | Pipelines that start |
|---|---|
| `invoice-worker` | Only `invoice-worker` |
| `orders/libs/contracts` | Both |
| `@launchway/cdk-patterns` | Every project that uses it |
| A README at the root | None |

## 9. Working with agents

Agents work well when they can find their way quickly, run checks that give a clear yes or no, and have little room to guess.

| What | Why it helps |
|---|---|
| **Instructions in layers.** A root `AGENTS.md`, with `CLAUDE.md` pointing to it, plus one per domain and one per project | An agent reads only the instructions for the part it's working on |
| **One command per task**, the same everywhere: `pnpm check`, `pnpm test <project>`, `pnpm synth <project>` | Clear pass or fail, with no project-specific steps to remember |
| **Generators** for every recurring change, such as a new project, event, migration, frontend or site (section 10) | New pieces are created consistently, with nothing copied by hand |
| **Repository skills** in `.claude/skills/`, for adding an endpoint, an event or a migration, or checking release status | Repeated workflows run the same way every time |
| **Checks that explain the fix**, for module boundaries, contracts and `cdk-nag` | When an agent breaks a rule, the error message tells it what to do |
| **Decision records** in `docs/decisions/`, and a guide per domain in `domains/<domain>/AGENTS.md` (with a `CLAUDE.md` that imports it) | Agents learn why things are the way they are, and the business vocabulary |
| **Guardrails.** Agents never deploy: only pipelines do, and prod needs a human approval | It's safe to let agents move fast |

### Knowledge model

A model of the repository lets an agent ask "who uses `OrderCreated`?" or "what breaks if I change this table?" without reading everything.

- **What it describes:** domains, projects, libraries, APIs, events, schemas and tables, frontends, sites, flags, decisions and terms. It also records how they relate: *belongs to*, *publishes*, *subscribes to*, *reads* or *writes*, *calls*, *mounts* and *decided by*.
- **Where it comes from:**
  - Most of it is generated from what the code already declares: the Nx dependency graph, OpenAPI files, event schemas, migrations, and the generated CloudFormation, which shows each project's subscriptions and database access.
  - Only business meaning is written by hand, in each domain's `AGENTS.md`.
- **How agents use it:** a generator (`@launchway/knowledge`) writes a catalog file, and a small local MCP server answers questions about it: `list_domains`, `describe_project`, `find_event` (producers and consumers), `who_owns(path)` and `search`. `pnpm knowledge` writes `docs/catalog/` from the code and the synthesized templates; `pnpm check` fails if it is stale. The server is registered in `.mcp.json`.
- **Kept accurate by CI:** a check fails if what a project declares differs from what its code does.

It lives in git, is reviewed in pull requests, changes together with the code, and costs nothing to run.

### The AWS plugin for agents

Every repository, including the ones Launchway creates, turns on AWS's official agent plugin, `aws-core@claude-plugins-official`, in `.claude/settings.json`:

```json
{ "enabledPlugins": { "aws-core@claude-plugins-official": true } }
```

- **What it adds:** skills for most AWS services, such as CDK, Lambda, API Gateway, EventBridge, Aurora, IAM, networking, observability and cost. It also adds a Well-Architected review skill and the AWS MCP server, which can search AWS documentation and call AWS APIs.
- **Where it fits:** the repository's rules say *how we build here*. The plugin explains *how a service works* when an agent needs more detail.
- **Agents never turn on anything that costs extra without the person's explicit approval.** Turning a cost switch on is a pull request that `CODEOWNERS` requires the platform owners to approve.
- **Repository rules come first.** The plugin gives general AWS advice, which sometimes differs from Launchway's decisions. For example, it presents Amplify as the default for websites, while Launchway uses S3 and CloudFront. `AGENTS.md` says that the repository's decisions win, and that a disagreement is raised in a pull request.
- **AWS access is limited.** The plugin calls AWS with the developer's local credentials. Agents use a read-only profile in staging and never have prod credentials, so deploying stays with the pipelines.
- **Fallback:** if the plugin's documentation tools are unavailable, agents use AWS's documentation website directly. This happened while this design was being researched.

### Well-Architected by default

The AWS Well-Architected Framework is the design philosophy of every Launchway repository. It applies to whatever is built in one: an API, a worker, a site, a data pipeline, a batch job, a container service, or something no generator makes yet. Its six pillars are not a list of services or settings to tick. They are the qualities every design weighs, and the questions to ask before choosing a technology. This section states them in general terms; `AGENTS.md`, the `/well-architected` skill, each project's README and the decision records refer to it.

**The six pillars.** Each pillar's intent and design principles below follow the framework's own wording ([AWS Well-Architected Framework](https://docs.aws.amazon.com/wellarchitected/latest/framework/workloads.html), each pillar's "Design principles"), phrased for any workload.

- **Operational excellence:** run and evolve the workload, understand how it behaves, and keep improving the procedures that support it.
  - Make the workload observable, with measures that show when a business outcome is at risk, and act on them.
  - Define the workload and its operations as code, and automate them safely, with guardrails such as approvals, rate limits and error thresholds.
  - Make frequent, small, reversible changes, so a failure has a small reach and is quick to undo.
  - Refine operations as the workload evolves, and keep procedures current and known to the people who use them.
  - Anticipate failure: work out how the workload can fail, and test the response before it happens.
  - Learn from every operational event and measure, failures and successes alike, and share what is learned.
  - Prefer managed services, which leave less to operate.
- **Security:** protect data, systems and assets; control who can reach which resources, and under which conditions; detect and respond to security events.
  - Build on a strong identity foundation: least privilege, separation of duties, and no long-lived static credentials.
  - Keep traceability: record, monitor and alert on actions and changes.
  - Apply security at every layer, not only at the edge.
  - Define security controls as code, so they are applied the same way every time.
  - Classify data by sensitivity, and protect it in transit and at rest.
  - Keep people away from data: tools and automation instead of direct access or manual handling.
  - Prepare for security events: a plan for detecting, investigating and recovering, and practice with it.
- **Reliability:** perform the intended function correctly and consistently, and recover from failures with minimal impact.
  - Recover from failure automatically, triggered by measures of business value rather than technical ones.
  - Test how the workload fails and how it recovers, not only how it works.
  - Scale horizontally: several small resources instead of one large one, with no single point of failure they all share.
  - Stop guessing capacity: follow demand, and know the limits and quotas that apply.
  - Make every change through automation, so it is tracked and reviewed.
- **Performance efficiency:** use computing resources efficiently to meet requirements, and keep that efficiency as demand changes and technologies evolve.
  - Use managed services for specialist technology instead of learning to host and run it.
  - Place the workload close to the people it serves when latency matters to them.
  - Build architectures that scale with demand, up and down.
  - Experiment often: compare options by measuring them, and keep tuning as requirements change.
  - Choose the approach that fits how the work and its data are actually used.
  - Design for change and variable demand: loosely coupled parts that scale on their own and absorb spikes and partial failures.
- **Cost optimization:** deliver business value at the lowest price point, and remove cost that no longer earns its place.
  - Treat cost as part of design and operation, through the workload's whole life.
  - Pay for consumption: match what is provisioned to what is used, and stop what is not needed.
  - Measure business outcomes against what they cost, and use that to choose between designs.
  - Use managed services and automation, so effort goes into what adds value.
  - Allocate cost to each part of the workload, so it is clear what each part costs.
- **Sustainability:** reduce the energy and resources the workload consumes, and the downstream impact of running it.
  - Understand the impact per unit of work, and set goals to reduce it as the workload grows.
  - Use resources fully: right-size them, and remove idle resources, processing and storage.
  - Adopt more efficient hardware and software as they become available, and design so that adopting them is easy.
  - Use the least resource-intensive approach that meets the requirement.
  - Keep only data with a purpose and an expiry, and process it close to where it is stored.

**How the philosophy is used.**

- **Consider all six pillars when designing anything**, not only the ones that seem to apply. A choice that looks small, such as a timeout, a retention period or where data is stored, usually touches several of them.
- **Name the trade-off a choice makes, and the pillar it favours.** Pillars often pull against each other: a design that recovers faster may cost more, and one that costs less may be slower. The framework expects trade-offs; what matters is that each one is made on purpose and is visible in the pull request.
- **Translate the pillars to the technology at hand.** The principles are the same for a function, a container, a database, a static site or a pipeline; only the way each one is met changes. Read how the chosen services behave (the AWS plugin helps) and what the patterns already do before deciding.
- **Record significant trade-offs in a decision record** (`docs/decisions/`). Its "Well-Architected pillar favoured" section names the pillar the decision favours and the one it gives up.
- **The repository's decisions still hold.** The pillars guide how to build within them; for example, anything with a fixed monthly cost still needs a person's explicit approval (section 5, "What costs money").

**Four levels, from automatic to on demand.**

**1. Defaults in the patterns.** The patterns in `@launchway/cdk-patterns` already make many of these choices, so a project that uses them starts from a sound baseline (examples below). A baseline is a starting point: each new design still considers the six pillars for what it adds.

**2. Checks on every build.** `cdk-nag` runs its AWS Solutions rules on every project's generated CloudFormation, and a violation fails the build. Ignoring a rule needs a written reason in the code, so the exception shows up in the pull request.

**3. Guidance when designing.**
- `AGENTS.md` asks agents to design whatever the person asks for with all six pillars in mind, to name the trade-off each choice makes, and points here.
- Each project's README, created by the generator, has a "Well-Architected notes" section: the same questions per pillar for every kind of project, then the facts of the project's generated starting point, to keep up to date as the project grows.
- Decision records name the pillar a trade-off favours. For example, NAT off favours cost over internet access from private subnets.

**4. Reviews on demand.** A repository skill, `/well-architected <project>`, reviews a project or a pending change against the six pillars. It asks the same general questions for every kind of workload, translated to the technologies the project actually uses, and answers them from evidence: the code, the patterns' sources, the synthesized CloudFormation and its `cdk-nag` results, and the knowledge catalog. It writes a report with prioritized fixes, and uses the plugin's Well-Architected review skill when the framework's best-practice IDs are wanted. It's run before a project's first prod release and whenever its architecture changes.

Later, each domain could also be registered as a workload in the AWS Well-Architected Tool for formal reviews.

**How Launchway's own patterns apply it today (examples).** These are facts about the current patterns, to show the principles at work. They are examples, not the definition of a pillar: another kind of workload meets the same principles in its own way.

| Pillar | Examples in the patterns |
|---|---|
| Operational excellence | Everything as code and deployed by pipelines, alarms in every pattern that notify the account's alerts topic, structured logs; tracing is available but off by default because it costs per trace |
| Security | Least-privilege permissions from `grant…` methods, encryption by default, no public buckets, an isolated devops account, a separate database user per project |
| Reliability | Three Availability Zones, retries and dead-letter queues, migrations that don't break running code, feature flags for rollback without a code redeploy |
| Performance efficiency | Serverless by default, ARM Lambdas, CloudFront caching |
| Cost optimization | NAT off by default, staging databases that pause themselves, cost tags per domain and project, budget alerts |
| Sustainability | ARM processors, scaling to zero, limited log retention, S3 lifecycle rules |

### AWS Context: a later step

AWS Context (generally available since December 2026) is a managed knowledge graph that agents query through MCP. It doesn't replace the knowledge model above:

- It's built for business and data context. No connector for GitHub or source code was found.
- Its ontologies and its learning from agent feedback are still in preview.
- Agents propose changes, which its own curation rules then accept or reject. That adds a second review process next to pull requests.
- Every operation is billed, at about $0.04 per agent unit, and no CloudFormation or CDK support was found.

**Where it fits later:** once real business data exists, it can explain what that data means, which the repository can't. The pipeline could publish the generated catalog and decision records to S3, and AWS Context would read them next to the business data. Agents across the company would then see both.

## 10. Launchway: the CLI

```bash
npx create-launchway my-startup      # a new repository with this whole setup (the questions are below)

pnpm new domain billing              # inside a repository created with it
pnpm new project billing invoice-api --kind api --lang python
pnpm new event orders OrderCancelled

pnpm launchway update                # bring Launchway improvements into this repository
```

The `migration`, `frontend` and `site` generators come later, with the SQL and sites patterns.

**What `create-launchway` asks**

On a terminal (both input and output) it asks each question in turn, with lists to pick from, and shows its progress and summaries in a frame drawn with `@clack/prompts`; it respects `NO_COLOR` and falls back to plain symbols on terminals without Unicode. Without one, every answer must come from flags or an `--answers` file, a missing answer fails with the flag that gives it, and the output is plain lines; `create-launchway --help` lists every flag. The questions, in order:

1. **The repository's name**, which is also the folder it creates.
2. **Which environments?** `staging → prod` (default), `dev → qa → staging → prod`, `dev → qa → staging → sandbox → prod`, or another list in deployment order, of at most eight.
   - **Which is production?** The environments named `prod` or `production` are, without a question (both, when both are in the list). Otherwise the CLI asks, listing every environment in order with the last one preselected (`--production <env>`); without a terminal it takes the last one and says so in the summary. An environment named `prod` or `production` is always production: `--production` or an answers file that chooses another one is refused (exit code 2), because the config check refuses it unmarked while another is marked.
   - **Flags and an answers file:** flags win. `--production` replaces the file's production marks, and `--approval` replaces the file's approvals.
   - **Which other environments need approval?** The CLI says that production always needs one, then offers the others, none chosen by default (`--approval <env>`, repeatable).
3. **Which accounts?** The CLI lists the AWS profiles on the machine, with the account each one belongs to, found as described in section 5 under "Finding AWS profiles". You pick a profile for devops and for each environment, and the account IDs are filled in; the profiles whose names match the account (`acme-prod` for prod) are listed first, as likely matches. You can also type an account ID that has no profile yet. For devops and the first two environments you can answer "later": a placeholder ID stands in until you write the real one in `platform/config/environments.ts`, and `pnpm account:deploy` refuses an account that still has one.
4. **Which region?** One for every account: the devops profile's region, or `us-east-1` by default.
5. **Checks before continuing:** each account must be different, devops can't also be an environment, and each chosen profile must be able to sign in. A profile that signs in to a different account than the one given is an error; a profile whose sign-in fails or has expired gets a warning, not an error. Expired sign-ins get one warning with the `aws sso login --profile <profile>` command to run, and say when one login covers several profiles (they share an `sso-session` in `~/.aws/config`); on a terminal you can then retry the check or go on. AWS's own error messages are shown only with `--verbose`.
6. **The GitHub repository** (owner and name) that will hold the code. The pipelines' role trusts it by name, unless its GitHub OIDC tokens use the immutable subject (`use_immutable_subject: true` in `gh api repos/<owner>/<repo>/actions/oidc/customization/sub`); then the repository's numeric IDs are written to `devops.github.ids` and the role trusts those. The GitHub CLI checks this when the repository exists. When it doesn't exist yet, only its owner is checked, and `pnpm github:setup` in the new repository checks the subject once it has created the repository, and writes the IDs if it uses the immutable subject. An owner that GitHub says doesn't exist stops the command; when the GitHub CLI can't tell (not installed, not signed in, no network), it warns.
7. **The platform owners** for `.github/CODEOWNERS`, as GitHub handles such as `@acme/platform`. `@<owner>` is suggested only when the GitHub CLI says the repository's owner is a user. When it is an organization, a bare `@<organization>` is refused, whether typed, given with `--codeowner` or in an `--answers` file (exit code 2): CODEOWNERS needs a user or a team, and an organization alone would require no review. When the GitHub CLI can't tell, nothing is suggested and any valid handle is accepted.
8. **Where alerts go:** one email for every account, or one per account. A role address that outlives people is best.
9. **Monthly budgets:** $20 for devops and $50 for each environment unless you change them. A budget is free and sends an email at 80% of actual and 100% of forecast spend.
10. **Whether to add the orders example** (section 8). The default is no.

It then prints the answers and the costs, and asks before it creates anything: `--yes` skips the question, `--dry-run` shows the plan (what it would run, in order) and writes nothing, and `--print-answers` prints the answers as JSON for a later `--answers`. `--verbose` also shows AWS's and the GitHub CLI's own messages, each command as it runs, and in a dry run the files and the preset's answers. On a terminal the commands' output goes to a log file, kept and named when a command fails. Ctrl+C (or Escape) at a question stops with exit code 130 and creates nothing.

Once the repository is created, it prints five short next steps, within 80 columns: run the checks, put the repository on GitHub and protect `main` (`pnpm github:setup`), check the accounts and emails (or fill in the account IDs left for later), set up the AWS accounts once from a laptop, and add a domain and a project. When git has no name and email, the first step is the first commit instead, with its commands. Each step in full, with this repository's commands, is in its **`NEXT-STEPS.md`**, which the preset writes from the answers and the first commit includes: the GitHub steps and the commands for doing them by hand (the ruleset's JSON among them), the table of accounts, regions and alert emails, the account setup in order (devops first, `pnpm account:bootstrap` and `pnpm account:deploy` for each account, approving the GitHub connection in the console, confirming the alerts emails, setting `accountSetupVersion` after an environment's first deploy, in a pull request), and the first domain and project. It is meant to be deleted once the steps are done; the README's "First steps", `AGENTS.md` and `docs/launchway/` keep what it explains. `--verbose` also prints it in the terminal.

**`pnpm github:setup`** (`launchway github setup`, in `@launchway/nx`) does the GitHub part with the GitHub CLI, for the repository in `devops.github`. It needs `gh` signed in (`gh auth login`) and says how to install or sign in when it isn't. It has three steps, each explained before it acts and confirmed with a yes or no, and skips what is already done, so it can run again:

1. **Create the repository and push**: `gh repo create <owner>/<repo> --private --source . --push` when it doesn't exist (private; it can be made public in its settings later). An empty repository gets the remote and the push; one whose `main` already is this folder's gets only the remote; one with other commits is left alone, as is a remote `origin` that points (or pushes) elsewhere. It says how many commits the push sends.
2. **Trust the repository's numeric IDs**: when `gh api repos/<owner>/<repo>/actions/oidc/customization/sub` says `use_immutable_subject: true`, it reads the IDs, writes them as `devops.github.ids` in `platform/config/environments.ts` (changing only that entry, then formatting the file), loads the config again to check them (putting the file back as it was when they don't load), commits ("Trust the repository's numeric IDs") and pushes, before `main` is protected. It pushes only when this folder's `main` is GitHub's `main` plus that commit; otherwise it lists the other commits and stops. When `main` is already protected it writes the file and leaves the commit to a pull request; while the IDs are not on GitHub's `main`, step 3 waits, and the command ends with exit code 1 and says what to do next (unless a person said no to step 2). Whenever `main` doesn't end protected, the last line says so. Otherwise nothing is needed.
3. **Protect `main`**: creates the ruleset named `main` (`MAIN_RULESET_JSON` in `@launchway/config`). One that is already there is compared with it; when they differ it shows how, and updates it only on a person's yes. On a private repository GitHub Free refuses rulesets, and it then says so plainly: upgrade the plan, or make the repository public if its code may be.

`--dry-run` runs only read-only `gh` and `git` commands and says what each step would do, with the exit code the real run would have; `--yes` asks nothing, but never changes a ruleset that is already there: a differing one is reported as a step left to do (exit code 1). In a new repository, `.claude/settings.json` makes an agent ask before running it in any form (even `--dry-run`, since a pattern that told the forms apart is easy to get around), and before `gh repo create` and `gh api` calls that set a method. Without a terminal and without either flag it refuses (exit code 2). It talks only to github.com (whatever `GH_HOST` is set to), never calls AWS, never shows `gh auth status`'s output, never force-pushes and never deletes anything. It compares and changes only the repository's own rulesets, not its organization's. It lives in `@launchway/nx`, beside the preset that writes `NEXT-STEPS.md` and the `launchway` command it extends, since a new package would need its own npm trusted publisher ([decision 0012](decisions/0012-github-setup-and-next-steps.md)).

Nothing else is asked. Everything else starts at its cheapest setting and is changed later in `platform/config/environments.ts`: each environment gets its own address range (`10.10.0.0/16`, `10.20.0.0/16`, and so on), NAT is `none`, every security module is off, there is no DNS domain, project APIs have no WAF, events are kept for one day, and only production (written with `production: true`) and the environments chosen at question 2 need an approval before they deploy. Turning on something that costs money is a pull request that the platform owners must approve (section 5, "What costs money").

**How it's built**

- **New repositories are written from templates in `@launchway/nx`.** Every file a new repository gets is kept there in its final form, with tokens only for the answers; the account config is rendered from the answers. Launchway's tests compare the preset's whole output for fixed answers with a committed snapshot, so every change to what new repositories get shows in a diff ([decision 0010](decisions/0010-templates-in-launchway-nx.md)).
- **Built on Nx's tools for this:**
  - an Nx plugin, `@launchway/nx`, holds the generators, the preset for new repositories and the update steps;
  - `create-launchway` is a small package (`packages/create-launchway`) that asks the questions, writes a minimal `package.json` and `pnpm-workspace.yaml`, installs Nx and `@launchway/nx`, and runs that preset with the answers (`LaunchwayAnswers` in `@launchway/config`). It works without prompts (flags, `--answers`, `--print-answers`) and has `--dry-run`.
- **Shared code is published as versioned npm packages**, such as `@launchway/cdk-patterns` and packages for the account setup, the pipelines and the checks. Repositories created with Launchway install them like any other dependency, so improvements arrive by raising a version. In Launchway's own repository they live in `packages/` (section 3) and are used from source; a repository's own values stay in `platform/config` and are passed to them ([decision 0005](decisions/0005-packages.md)). They are published as compiled JavaScript with type declarations, packed by pnpm, and `pnpm check:packages` installs the tarballs outside the repository to prove they work ([decision 0006](decisions/0006-package-builds.md)).
- **Each repository's own files are updated by a command.** When a new version needs files changed, `pnpm launchway update` makes the changes through Nx migrations, and they're reviewed in a pull request. It raises every `@launchway/*` package together in the catalog, installs them, runs the new version's migrations (which patch the files the repository owns and return manual steps for what they can't change safely), and leaves the result uncommitted; `--dry-run` shows the change from a temporary worktree (`packages/nx/MIGRATIONS.md` in Launchway's repository).
- **New repositories start without domains.** `create-launchway` creates the platform, the tools and the patterns, with no domain; the orders example (section 8) is added only on request (`--example`). The end-to-end test creates a repository with it and runs its checks.
- **Only the answers are copied** into a new repository: the name, the accounts, the region, the GitHub repository, the code owners, the alert emails and the budgets. The accounts, the region, the GitHub repository, the alert emails and the budgets stay in a single config file, `platform/config/environments.ts`, checked by `defineConfig` from `@launchway/config`; the code owners go in `.github/CODEOWNERS`.
- **Tested end to end in CI.** CI creates a new repository in a temporary folder and runs every generator, then the checks and the CloudFormation build. A version is only published if all of it passes.
- **Costs before commitment.** `create-launchway` turns on nothing with a fixed monthly cost, so it asks no question about one. Before it creates anything, it prints a summary of fixed and usage-based costs per account; the figures are data in `@launchway/config` (`costs.ts`), with a pricing link for each. The prices are us-east-1's, and the summary says so when another region is chosen. `pnpm account:deploy` prints the account's fixed-cost switches, with their estimated monthly cost, before asking for confirmation. A command that shows the current fixed costs of every account at any time is later work.
- **Comes with the agent setup:** the AWS plugin, the agent instructions, the repository skills (the `/well-architected` review among them), and the Well-Architected Framework as the design philosophy for anything built in the repository (section 9).
- **Agent-friendly.** Every command also works without prompts when given flags, and has a dry-run mode. Every Launchway command prints its usage and does nothing else when `--help` (or `-h`) is anywhere in its arguments. Each generator's options are described in a JSON schema that agents can read.
- **Published on public npm, from CI.** A version is set in a pull request; pushing its tag `v<version>` on main starts a workflow that runs the checks and the end-to-end test, then waits for the owner's approval and publishes every package with npm trusted publishing (no npm token anywhere) and provenance ([decision 0009](decisions/0009-publishing.md)).


## 11. Resolved questions

| Question | Answer |
|---|---|
| Region | `us-east-1` by default, set per environment |
| Address ranges | The defaults assume new accounts with no existing networks to fit around; each range can be changed |
| Account creation | A person creates the accounts in AWS Organizations; Launchway doesn't (section 5, "Setting up an account") |
| NAT | Starts at `none` in every environment |
| Frontend framework | Vite and React |
| Name | Launchway, published on public npm |
| Updates to repositories created with Launchway | Yes, through versioned packages and `pnpm launchway update` |
| AWS Context | Not now. It may be added later for business context |

## 12. What has been tested

Tested locally with throwaway code, without deploying anything to AWS:

- A Python app and its shared libraries are packaged for Linux ARM without Docker, and import correctly outside the repository.
- CDK generates the three-zone VPC, and a fourth zone can be added later without moving existing subnets when it is reserved.
- A project stack can use the shared VPC through Parameter Store with no lookups at build time.
- Switching between the three NAT modes changes only the NAT and its routes, not the subnets.
- Node 26 runs a TypeScript CDK app directly, without a separate build step.
- CDK generates the shared bus in a platform stack and a subscription in a project stack, with the project reading the bus ARN from Parameter Store. The TypeScript types for these classes were not checked.
- CDK generates a shared Aurora PostgreSQL 18.6 cluster that pauses itself, has the Data API on and sits in isolated subnets. It also generates a domain database stack that creates the schema through the platform's function and then runs the migrations. The functions' code is only a placeholder.

Built into Launchway and run by `pnpm check`, without deploying:

- The tooling: pnpm, uv and Nx together, Biome, Ruff, Pyright, Vitest and pytest, the lockfile check, and the pre-commit hook (gitleaks blocks a planted key).
- The repository checks: dependency rules (including Python imports that aren't declared), breaking changes to event schemas and OpenAPI files, and IAM users in templates. Each was shown to fail on a planted violation.
- The shared patterns: every pattern in one stack synthesizes for staging and prod with no `cdk-nag` errors; prod gets deletion protection, point-in-time recovery and termination protection.
- An example with a TypeScript API and a Python worker sharing one event: both projects synthesize, their tests pass, and the generated event types fail the check when the schema changes without regenerating them.
- Section 8's table: an integration test applies each change to a copy of a repository and checks which pipelines would start, plus a `uv.lock`-only change that affects only the Python project.
- The pipelines app synthesizes one pipeline per deploy unit with the right stages, approvals and per-account role scoping, and no trigger on the source.
- Feature flags: a domain's infrastructure creates the AppConfig resources from `flags.json`, a project reads a flag with access to that one configuration only, and both readers fall back safely when AppConfig fails.

Run by `pnpm e2e`, from packages published to a local registry: `create-launchway` with and without the example, every generator in the new repository, and `pnpm launchway update`, each followed by `pnpm check` in that repository.

Deployed for real, to a devops and a staging account:

- `pnpm account:bootstrap` and `pnpm account:deploy` set up devops and staging from a laptop, with an IAM Identity Center profile; staging trusts only devops.
- The GitHub connection, approved in the console, lets every pipeline read the repository. The AWS app must be installed on the GitHub account that owns the repository.
- A push to `main` runs the GitHub Action, which starts only the affected pipelines, pinned to the pushed commit: the `platform-pipelines` pipeline first, then a domain's `infra/`, then its projects. Every pipeline built once and deployed to staging across accounts; ARM small had enough memory.
- A domain's `infra/` created the AppConfig resources and published their IDs, which a project then read at deploy time.
- `pnpm release:status` reports the commit as reached in staging.

What the first real deploy found, all fixed:

- GitHub can sign a repository's OIDC tokens with the **immutable subject** (`repo:<owner>@<id>/<repo>@<id>:ref:...`). The deploy role then trusts that form, from the IDs in `devops.github.ids` in platform/config (section 10, question 6).
- A just-started pipeline execution can be invisible for a few seconds; the Action asks again for up to a minute.
- The automatic first run of new pipelines has no order: a project can fail before its domain's `infra/` has published what it reads. Retry the failed stage.
- A pipeline must never reach an environment whose account ID is still a placeholder: pipelines stop before the first one (`deployableEnvironments`), and `release:status` lists only those environments and leaves out the pipelines' own pipeline.
- A protected environment such as prod works end to end: Prepare creates the change sets before the approval, `pnpm release:approve` shows them and approves from the terminal, and Deploy executes exactly those change sets; a commit with no change prepares no change.
- CDK writes `cdk.context.json` (Availability Zones lookup) on the first `account:deploy`; it is committed, since the command refuses a dirty tree.

Still to confirm: whether CloudFormation waits for the AppConfig deployment to finish, how a `platform-pipelines` run that updates its own pipeline definition ends, the open points in "Events between projects", and stage rollback.

Not tested yet: the PostgreSQL permission model in "SQL databases" (to be checked against a local PostgreSQL when the database pattern is built).
