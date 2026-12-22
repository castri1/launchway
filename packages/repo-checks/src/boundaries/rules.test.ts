import { describe, expect, it } from "vitest";
import { type BoundaryGraph, checkBoundaries, expectedTags, parseTags } from "./rules.ts";

/** A workspace with one project of every kind. */
const PROJECTS = {
  // Launchway (packages/)
  cdkPatterns: { root: "packages/cdk-patterns", tags: ["scope:launchway", "type:lib"] },
  lwConfig: { root: "packages/config", tags: ["scope:launchway", "type:lib"] },
  lwPipelines: { root: "packages/pipelines", tags: ["scope:launchway", "type:lib"] },
  lwAccounts: { root: "packages/accounts", tags: ["scope:launchway", "type:lib"] },
  lwRepoChecks: { root: "packages/repo-checks", tags: ["scope:launchway", "type:tool"] },
  // global
  common: { root: "libs/ts/common", tags: ["scope:global", "type:lib"] },
  pyCommon: { root: "libs/py/common", tags: ["scope:global", "type:lib"] },
  // platform
  environments: { root: "platform/environments", tags: ["scope:platform", "type:lib"] },
  pipelines: { root: "platform/pipelines", tags: ["scope:platform", "type:project"] },
  accounts: { root: "platform/accounts", tags: ["scope:platform", "type:project"] },
  repoChecks: { root: "tools/repo-checks", tags: ["scope:platform", "type:tool"] },
  // orders domain
  ordersApi: {
    root: "domains/orders/projects/orders-api/app",
    tags: ["domain:orders", "type:project"],
  },
  ordersInfra: {
    root: "domains/orders/projects/orders-api/infra",
    tags: ["domain:orders", "type:project"],
  },
  invoiceWorker: {
    root: "domains/orders/projects/invoice-worker/app",
    tags: ["domain:orders", "type:project"],
  },
  ordersShared: { root: "domains/orders/libs/shared", tags: ["domain:orders", "type:lib"] },
  ordersMoney: { root: "domains/orders/libs/money", tags: ["domain:orders", "type:lib"] },
  ordersContracts: {
    root: "domains/orders/libs/contracts",
    tags: ["domain:orders", "type:contracts"],
  },
  // billing domain
  billingApi: {
    root: "domains/billing/projects/billing-api/app",
    tags: ["domain:billing", "type:project"],
  },
  billingShared: { root: "domains/billing/libs/shared", tags: ["domain:billing", "type:lib"] },
  billingContracts: {
    root: "domains/billing/libs/contracts",
    tags: ["domain:billing", "type:contracts"],
  },
} as const;

type Name = keyof typeof PROJECTS;

function graphWith(...edges: [Name, Name][]): BoundaryGraph {
  return {
    projects: Object.entries(PROJECTS).map(([name, p]) => ({
      name,
      root: p.root,
      tags: [...p.tags],
    })),
    dependencies: edges.map(([source, target]) => ({ source, target })),
  };
}

function problems(source: Name, target: Name): string[] {
  return checkBoundaries(graphWith([source, target]));
}

describe("allowed dependencies", () => {
  it.each<[Name, Name]>([
    // projects
    ["ordersApi", "ordersShared"],
    ["ordersApi", "common"],
    ["ordersApi", "pyCommon"],
    ["ordersApi", "ordersContracts"],
    ["ordersApi", "billingContracts"],
    ["ordersInfra", "cdkPatterns"],
    ["ordersInfra", "environments"],
    // domain libraries
    ["ordersShared", "common"],
    ["ordersShared", "ordersMoney"],
    ["ordersShared", "ordersContracts"],
    ["ordersShared", "billingContracts"],
    ["ordersShared", "environments"],
    // contracts
    ["ordersContracts", "common"],
    ["ordersContracts", "environments"],
    // Launchway libraries, from anywhere
    ["ordersApi", "lwConfig"],
    ["ordersShared", "cdkPatterns"],
    ["ordersContracts", "lwConfig"],
    ["common", "lwConfig"],
    ["environments", "lwConfig"],
    ["accounts", "cdkPatterns"],
    // Launchway's account setup and pipelines, from platform (tools/ included)
    ["pipelines", "lwPipelines"],
    ["accounts", "lwAccounts"],
    ["repoChecks", "lwPipelines"],
    // Launchway, on itself only
    ["cdkPatterns", "lwConfig"],
    ["lwPipelines", "cdkPatterns"],
    ["lwRepoChecks", "lwConfig"],
    ["lwRepoChecks", "lwPipelines"],
    // platform
    ["pipelines", "common"],
    ["pipelines", "environments"],
    ["pipelines", "accounts"],
    ["accounts", "environments"],
    // tools depend on anything
    ["repoChecks", "ordersApi"],
    ["repoChecks", "billingShared"],
    ["repoChecks", "pipelines"],
  ])("%s -> %s", (source, target) => {
    expect(problems(source, target)).toEqual([]);
  });

  it("ignores self-dependencies and dependencies on unknown (external) nodes", () => {
    const graph = graphWith(["ordersApi", "ordersApi"]);
    graph.dependencies.push({ source: "ordersApi", target: "npm:zod" });
    expect(checkBoundaries(graph)).toEqual([]);
  });
});

describe("forbidden dependencies", () => {
  it.each<[Name, Name, string]>([
    // projects never import projects
    ["ordersApi", "invoiceWorker", "projects never import other projects"],
    ["ordersApi", "billingApi", "projects never import other projects"],
    ["ordersShared", "ordersApi", "projects never import other projects"],
    // domains never import other domains
    ["ordersApi", "billingShared", "domains never import other domains, except their contracts"],
    ["ordersShared", "billingShared", "domains never import other domains, except their contracts"],
    // contracts may depend only on global libraries
    ["ordersContracts", "ordersShared", "contracts may depend only on global libraries"],
    ["ordersContracts", "billingContracts", "contracts may depend only on global libraries"],
    // global libraries depend only on global libraries
    [
      "common",
      "ordersShared",
      "global libraries in libs/ may depend only on other global libraries",
    ],
    [
      "common",
      "ordersContracts",
      "global libraries in libs/ may depend only on other global libraries",
    ],
    // platform is closed except for its libraries
    [
      "ordersInfra",
      "pipelines",
      "only platform libraries (scope:platform, type:lib) may be depended on",
    ],
    ["common", "accounts", "only platform libraries (scope:platform, type:lib) may be depended on"],
    [
      "ordersApi",
      "repoChecks",
      "only platform libraries (scope:platform, type:lib) may be depended on",
    ],
    // Launchway never depends on a repository's own code, its tools included
    [
      "cdkPatterns",
      "environments",
      "Launchway packages (packages/, scope:launchway) may depend only on other Launchway packages",
    ],
    [
      "lwPipelines",
      "pipelines",
      "Launchway packages (packages/, scope:launchway) may depend only on other Launchway packages",
    ],
    [
      "cdkPatterns",
      "common",
      "Launchway packages (packages/, scope:launchway) may depend only on other Launchway packages",
    ],
    [
      "lwRepoChecks",
      "ordersApi",
      "Launchway packages (packages/, scope:launchway) may depend only on other Launchway packages",
    ],
    // Launchway's tools are run, not depended on, even by tools/
    ["ordersApi", "lwRepoChecks", "are commands: outside packages/, nothing may depend on them"],
    ["pipelines", "lwRepoChecks", "are commands: outside packages/, nothing may depend on them"],
    ["repoChecks", "lwRepoChecks", "are commands: outside packages/, nothing may depend on them"],
    // Launchway's account setup and pipelines are for platform only
    ["ordersInfra", "lwPipelines", "may be used only by platform projects (scope:platform)"],
    ["ordersShared", "lwAccounts", "may be used only by platform projects (scope:platform)"],
    ["common", "lwPipelines", "may be used only by platform projects (scope:platform)"],
    // platform never depends on a domain
    [
      "pipelines",
      "ordersApi",
      "platform may depend only on Launchway libraries (packages/), global libraries",
    ],
    [
      "environments",
      "ordersContracts",
      "platform may depend only on Launchway libraries (packages/), global libraries",
    ],
  ])("%s -> %s", (source, target, rule) => {
    const result = problems(source, target);
    expect(result).toHaveLength(1);
    expect(result[0]).toContain(`${source} (`);
    expect(result[0]).toContain(`must not depend on ${target} (`);
    expect(result[0]).toContain(rule);
    expect(result[0]).toContain("Fix: ");
  });

  it("writes one line in the documented format", () => {
    expect(problems("ordersApi", "billingShared")).toEqual([
      "ordersApi (domain:orders, type:project) must not depend on billingShared (domain:billing, type:lib): " +
        "domains never import other domains, except their contracts. " +
        "Fix: remove the import of billingShared from domains/orders/projects/orders-api/app; " +
        "if several domains need the code, move it to libs/; to use the billing domain's data or behaviour, " +
        "call its API or consume its events, using the types in domains/billing/libs/contracts.",
    ]);
  });

  it("suggests a domain library for code shared by two projects of one domain", () => {
    expect(problems("ordersApi", "invoiceWorker")[0]).toContain(
      "move the shared code to domains/orders/libs/",
    );
  });

  it("reports each forbidden edge once and in a stable order", () => {
    const result = checkBoundaries(
      graphWith(
        ["ordersApi", "billingApi"],
        ["common", "ordersShared"],
        ["ordersApi", "billingApi"],
      ),
    );
    expect(result).toHaveLength(2);
    expect(result[0]).toMatch(/^common /);
    expect(result[1]).toMatch(/^ordersApi /);
  });
});

describe("tags", () => {
  it("accepts one scope and one type tag and ignores other prefixes", () => {
    expect(parseTags(["npm:private", "domain:orders", "type:lib"])).toEqual({
      ok: true,
      scope: { kind: "domain", domain: "orders" },
      type: "lib",
    });
  });

  it.each([
    [[], "has 0 scope tags"],
    [["type:lib"], "has 0 scope tags"],
    [["scope:global"], "has 0 type tags"],
    [["scope:global", "domain:orders", "type:lib"], "has 2 scope tags"],
    [["scope:global", "type:lib", "type:tool"], "has 2 type tags"],
    [["scope:shared", "type:lib"], "has unknown tag(s) scope:shared"],
    [["scope:global", "type:app"], "has unknown tag(s) type:app"],
    [["domain:Orders", "type:lib"], "has unknown tag(s) domain:Orders"],
  ])("rejects %j", (tags, problem) => {
    expect(parseTags(tags)).toEqual({ ok: false, problem });
  });

  it("reports a project with bad tags with the fix and the tags its folder requires", () => {
    const graph: BoundaryGraph = {
      projects: [
        {
          name: "orders-api",
          root: "domains/orders/projects/orders-api/app",
          tags: ["type:project"],
        },
      ],
      dependencies: [],
    };
    expect(checkBoundaries(graph)).toEqual([
      "orders-api (domains/orders/projects/orders-api/app) has 0 scope tags [type:project]: every project needs " +
        "exactly one scope tag (scope:launchway, scope:global, scope:platform or domain:<name>) and exactly one type tag " +
        "(type:lib, type:project, type:contracts or type:tool). Fix: set the tags to domain:orders, type:project in " +
        '"nx": { "tags": [...] } in domains/orders/projects/orders-api/app/package.json, or "tags" in ' +
        "domains/orders/projects/orders-api/app/project.json, as its folder requires.",
    ]);
  });

  it("skips the dependency rules for a project whose tags are wrong", () => {
    const graph = graphWith(["ordersApi", "billingApi"]);
    const billing = graph.projects.find((p) => p.name === "billingApi");
    if (billing) billing.tags = [];
    const result = checkBoundaries(graph);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatch(/^billingApi .* has 0 scope tags/);
  });
});

describe("tags must match the folder", () => {
  it.each([
    ["libs/ts/common", "scope:global", ["lib"]],
    ["libs/py/common", "scope:global", ["lib"]],
    ["domains/orders/libs/contracts", "domain:orders", ["contracts"]],
    ["domains/orders/libs/shared", "domain:orders", ["lib"]],
    ["domains/orders/projects/orders-api/app", "domain:orders", ["project"]],
    ["domains/orders/projects/orders-api/infra", "domain:orders", ["project"]],
    ["domains/orders/infra", "domain:orders", ["project"]],
    ["sites/shop", "scope:platform", ["project"]],
    ["platform/environments", "scope:platform", ["lib", "project"]],
    ["platform/pipelines", "scope:platform", ["lib", "project"]],
    ["tools/repo-checks", "scope:platform", ["tool"]],
    ["packages/cdk-patterns", "scope:launchway", ["lib", "tool"]],
    ["packages/nx", "scope:launchway", ["lib", "tool"]],
  ])("%s requires %s with type %j", (root, scope, types) => {
    expect(expectedTags(root)).toEqual({ scope, types });
  });

  it.each(["somewhere/else", ".", "domains/orders/docs", "domains/orders", "libs", "packages"])(
    "has no requirement for %s",
    (root) => {
      expect(expectedTags(root)).toBeUndefined();
    },
  );

  it.each([
    // [folder, tags that do not match, tags it requires]
    ["libs/ts/common", ["domain:orders", "type:lib"], "scope:global, type:lib"],
    ["libs/py/common", ["scope:global", "type:tool"], "scope:global, type:lib"],
    ["domains/orders/libs/shared", ["scope:global", "type:lib"], "domain:orders, type:lib"],
    ["domains/orders/libs/shared", ["domain:billing", "type:lib"], "domain:orders, type:lib"],
    [
      "domains/orders/libs/contracts",
      ["domain:orders", "type:lib"],
      "domain:orders, type:contracts",
    ],
    [
      "domains/orders/projects/orders-api/app",
      ["domain:orders", "type:lib"],
      "domain:orders, type:project",
    ],
    ["domains/orders/infra", ["domain:orders", "type:lib"], "domain:orders, type:project"],
    ["sites/shop", ["scope:platform", "type:lib"], "scope:platform, type:project"],
    [
      "platform/pipelines",
      ["scope:platform", "type:tool"],
      "scope:platform, type:lib or type:project",
    ],
    [
      "platform/environments",
      ["scope:global", "type:lib"],
      "scope:platform, type:lib or type:project",
    ],
    ["tools/generators", ["scope:platform", "type:lib"], "scope:platform, type:tool"],
    ["packages/config", ["scope:global", "type:lib"], "scope:launchway, type:lib or type:tool"],
    ["packages/nx", ["scope:platform", "type:tool"], "scope:launchway, type:lib or type:tool"],
  ])("fails %s tagged %j", (root, tags, required) => {
    const result = checkBoundaries({
      projects: [{ name: "p", root, tags, configFile: "package.json" }],
      dependencies: [],
    });
    expect(result).toEqual([
      `p (${root}) has tags ${tags.join(", ")} but its folder requires ${required}: tags must match the folder, ` +
        "so that the dependency rules apply to the code where it lives. " +
        `Fix: set the tags to ${required} in "nx": { "tags": [...] } in ${root}/package.json; ` +
        "if the code belongs somewhere else, move it to that folder instead.",
    ]);
  });

  it("names project.json when that is where the tags live", () => {
    const [message] = checkBoundaries({
      projects: [
        {
          name: "launchway-common",
          root: "libs/py/common",
          tags: ["scope:platform", "type:lib"],
          configFile: "project.json",
        },
      ],
      dependencies: [],
    });
    expect(message).toContain(
      'Fix: set the tags to scope:global, type:lib in "tags" in libs/py/common/project.json;',
    );
  });

  it("accepts both types the platform folder allows", () => {
    const projects = [
      { name: "env", root: "platform/environments", tags: ["scope:platform", "type:lib"] },
      { name: "pipes", root: "platform/pipelines", tags: ["scope:platform", "type:project"] },
    ];
    expect(checkBoundaries({ projects, dependencies: [] })).toEqual([]);
  });

  it("does not check the dependencies of a project whose tags do not match its folder", () => {
    // Mis-tagged as global to escape the domain rules: the tag mismatch is the one reported.
    const result = checkBoundaries({
      projects: [
        {
          name: "billing-lib",
          root: "domains/billing/libs/shared",
          tags: ["domain:billing", "type:lib"],
        },
        { name: "sneaky", root: "domains/orders/libs/shared", tags: ["scope:global", "type:lib"] },
      ],
      dependencies: [{ source: "sneaky", target: "billing-lib" }],
    });
    expect(result).toHaveLength(1);
    expect(result[0]).toMatch(
      /^sneaky \(domains\/orders\/libs\/shared\) has tags scope:global, type:lib but its folder requires domain:orders, type:lib/,
    );
  });
});

describe("projects outside the known folders", () => {
  it.each([
    "somewhere/else",
    "scripts/deploy",
    "domains/orders/docs",
    "domains/orders",
    "libs",
    ".",
  ])("fails a project in %s, even one tagged type:tool", (root) => {
    const result = checkBoundaries({
      projects: [{ name: "escape", root, tags: ["scope:platform", "type:tool"] }],
      dependencies: [],
    });
    expect(result).toEqual([
      `escape (${root}) is outside the folders where projects may live: projects live only in ` +
        "packages/<name>, libs/<ts|py>/<name>, domains/<domain>/libs/<name>, domains/<domain>/libs/contracts, " +
        "domains/<domain>/projects/<project>/<app|infra>, domains/<domain>/infra, platform/<name>, " +
        "sites/<name> and tools/<name>, so that the dependency rules know what each one is. " +
        'Fix: move it into one of those folders (see AGENTS.md, "Layout"), then set the tags that folder requires.',
    ]);
  });

  it("does not let such a project's dependencies through", () => {
    const result = checkBoundaries({
      projects: [
        { name: "escape", root: "scripts/x", tags: ["scope:platform", "type:tool"] },
        {
          name: "orders-api",
          root: "domains/orders/projects/orders-api/app",
          tags: ["domain:orders", "type:project"],
        },
      ],
      dependencies: [{ source: "escape", target: "orders-api" }],
    });
    expect(result).toHaveLength(1);
    expect(result[0]).toMatch(/^escape \(scripts\/x\) is outside the folders/);
  });
});

describe("parts of one project", () => {
  const project = (name: string, root: string, domain = "orders") => ({
    name,
    root,
    tags: [`domain:${domain}`, "type:project"],
  });

  it("allows a project's infra to depend on its app", () => {
    const result = checkBoundaries({
      projects: [
        project("orders-api-app", "domains/orders/projects/orders-api/app"),
        project("orders-api-infra", "domains/orders/projects/orders-api/infra"),
      ],
      dependencies: [
        { source: "orders-api-infra", target: "orders-api-app" },
        { source: "orders-api-app", target: "orders-api-infra" },
      ],
    });
    expect(result).toEqual([]);
  });

  it("still forbids the infra of one project depending on another project's app", () => {
    const result = checkBoundaries({
      projects: [
        project("orders-api-infra", "domains/orders/projects/orders-api/infra"),
        project("invoice-worker-app", "domains/orders/projects/invoice-worker/app"),
        // A name that shares a prefix must not count as the same project.
        project("orders-api-v2-app", "domains/orders/projects/orders-api-v2/app"),
      ],
      dependencies: [
        { source: "orders-api-infra", target: "invoice-worker-app" },
        { source: "orders-api-infra", target: "orders-api-v2-app" },
      ],
    });
    expect(result).toHaveLength(2);
    for (const message of result) expect(message).toContain("projects never import other projects");
  });

  it("does not treat the domain's own infra as part of a project", () => {
    const result = checkBoundaries({
      projects: [
        project("orders-infra", "domains/orders/infra"),
        project("orders-api-app", "domains/orders/projects/orders-api/app"),
      ],
      dependencies: [{ source: "orders-infra", target: "orders-api-app" }],
    });
    expect(result).toHaveLength(1);
  });
});

describe("undeclared Python imports", () => {
  const undeclaredImport = {
    module: "launchway_billing_shared",
    file: "domains/orders/libs/shared/src/launchway_orders_shared/money.py",
    line: 3,
    distribution: "launchway-billing-shared",
  };

  it("reports a forbidden import with the rule and where the import is", () => {
    const result = checkBoundaries({
      projects: [
        {
          name: "orders-shared",
          root: "domains/orders/libs/shared",
          tags: ["domain:orders", "type:lib"],
        },
        {
          name: "billing-shared",
          root: "domains/billing/libs/shared",
          tags: ["domain:billing", "type:lib"],
        },
      ],
      dependencies: [{ source: "orders-shared", target: "billing-shared", undeclaredImport }],
    });
    expect(result).toEqual([
      "orders-shared (domain:orders, type:lib) must not depend on billing-shared (domain:billing, type:lib): " +
        "domains never import other domains, except their contracts. It imports `launchway_billing_shared` in " +
        "domains/orders/libs/shared/src/launchway_orders_shared/money.py:3 without declaring the dependency in " +
        "domains/orders/libs/shared/pyproject.toml. Fix: remove the import of billing-shared from domains/orders/libs/shared; " +
        "if several domains need the code, move it to libs/; to use the billing domain's data or behaviour, call its API " +
        "or consume its events, using the types in domains/billing/libs/contracts.",
    ]);
  });

  it("reports an allowed import that is not declared, with how to declare it", () => {
    const result = checkBoundaries({
      projects: [
        {
          name: "orders-shared",
          root: "domains/orders/libs/shared",
          tags: ["domain:orders", "type:lib"],
        },
        { name: "launchway-common", root: "libs/py/common", tags: ["scope:global", "type:lib"] },
      ],
      dependencies: [
        {
          source: "orders-shared",
          target: "launchway-common",
          undeclaredImport: {
            ...undeclaredImport,
            module: "launchway_common",
            distribution: "launchway-common",
          },
        },
      ],
    });
    expect(result).toEqual([
      "orders-shared (domains/orders/libs/shared) imports `launchway_common` from launchway-common in " +
        "domains/orders/libs/shared/src/launchway_orders_shared/money.py:3 but does not declare the dependency, " +
        "so Nx cannot see it: affected projects, pipelines and these rules would miss it. " +
        'Fix: add "launchway-common" to [project] dependencies in domains/orders/libs/shared/pyproject.toml, ' +
        "add `launchway-common = { workspace = true }` under [tool.uv.sources] there, and run `uv lock`.",
    ]);
  });
});

describe("Launchway packages installed from npm (a repository created with Launchway)", () => {
  /** This workspace without packages/, and one edge to an installed package (an Nx external node). */
  function npmProblems(source: Name, packageName: string, version = ""): string[] {
    const graph = graphWith();
    graph.projects = graph.projects.filter((p) => !p.root.startsWith("packages/"));
    graph.dependencies.push({
      source,
      target: `npm:${packageName}${version}`,
      targetPackage: packageName,
    });
    return checkBoundaries(graph);
  }

  it.each<[Name, string]>([
    ["pipelines", "@launchway/pipelines"],
    ["accounts", "@launchway/accounts"],
    ["repoChecks", "@launchway/pipelines"],
    ["ordersInfra", "@launchway/cdk-patterns"],
    ["ordersApi", "@launchway/common"],
    ["ordersApi", "@launchway/flags"],
    ["common", "@launchway/config"],
    ["environments", "@launchway/platform-shared"],
    ["ordersApi", "zod"],
  ])("allows %s -> npm:%s", (source, packageName) => {
    expect(npmProblems(source, packageName)).toEqual([]);
  });

  it.each<[Name, string, string]>([
    [
      "ordersInfra",
      "@launchway/pipelines",
      "may be used only by platform projects (scope:platform)",
    ],
    [
      "ordersShared",
      "@launchway/accounts",
      "may be used only by platform projects (scope:platform)",
    ],
    ["common", "@launchway/pipelines", "may be used only by platform projects (scope:platform)"],
    ["ordersApi", "@launchway/nx", "are commands: outside packages/, nothing may depend on them"],
    [
      "ordersInfra",
      "@launchway/knowledge",
      "are commands: outside packages/, nothing may depend on them",
    ],
    [
      "pipelines",
      "@launchway/release",
      "are commands: outside packages/, nothing may depend on them",
    ],
    [
      "repoChecks",
      "@launchway/repo-checks",
      "are commands: outside packages/, nothing may depend on them",
    ],
    ["accounts", "create-launchway", "are commands: outside packages/, nothing may depend on them"],
  ])("forbids %s -> npm:%s", (source, packageName, rule) => {
    const result = npmProblems(source, packageName);
    expect(result).toHaveLength(1);
    expect(result[0]).toContain(`${source} (`);
    expect(result[0]).toContain(`must not depend on ${packageName} (npm package): `);
    expect(result[0]).toContain(rule);
    expect(result[0]).toContain(
      `Fix: remove the dependency on ${packageName} from ${PROJECTS[source].root} (its imports, and the entry in its package.json); `,
    );
  });

  it("applies to a second version of a package (npm:<name>@<version>)", () => {
    expect(npmProblems("ordersInfra", "@launchway/pipelines", "@1.2.0")).toHaveLength(1);
  });

  it("gives the same rule and fix as for the package as a project here", () => {
    const asProject = problems("ordersInfra", "lwPipelines")[0] as string;
    const asNpm = npmProblems("ordersInfra", "@launchway/pipelines")[0] as string;
    const ruleAndFix = (message: string) => message.slice(message.indexOf("): ") + 3);
    expect(ruleAndFix(asNpm)).toBe(ruleAndFix(asProject));
    expect(asNpm).toMatchInlineSnapshot(
      `"ordersInfra (domain:orders, type:project) must not depend on @launchway/pipelines (npm package): @launchway/accounts and @launchway/pipelines (the account setup and the pipelines) may be used only by platform projects (scope:platform), such as platform/accounts and platform/pipelines. Fix: remove the dependency on @launchway/pipelines from domains/orders/projects/orders-api/infra (its imports, and the entry in its package.json); for the repository's config use @launchway/config (or platform/config), for shared platform helpers @launchway/platform-shared, and for CDK patterns @launchway/cdk-patterns."`,
    );
  });
});
