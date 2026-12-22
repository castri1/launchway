import { describe, expect, it } from "vitest";
import domainGenerator from "../domain/generator.ts";
import eventGenerator from "../event/generator.ts";
import { read, readJson, repository } from "../test-helpers.ts";
import projectGenerator, {
  COMPUTE_NOTICE,
  costNotice,
  type Kind,
  type Lang,
  pythonLiteral,
} from "./generator.ts";

async function billing() {
  const tree = repository();
  await domainGenerator(tree, { name: "billing" });
  await eventGenerator(tree, { domain: "billing", name: "InvoicePaid", producer: "invoice-api" });
  return tree;
}

const root = (project: string) => `domains/billing/projects/${project}`;

describe("project generator", () => {
  const combinations: [Kind, Lang, string[]][] = [
    [
      "api",
      "ts",
      [
        "app/openapi.yaml",
        "app/src/index.ts",
        "app/src/get-health.ts",
        "app/src/index.test.ts",
        "app/package.json",
      ],
    ],
    [
      "api",
      "python",
      [
        "app/openapi.yaml",
        "app/src/billing_p/handler.py",
        "app/tests/test_handler.py",
        "app/pyproject.toml",
        "app/project.json",
      ],
    ],
    [
      "worker",
      "ts",
      ["app/src/index.ts", "app/src/validation.ts", "app/src/index.test.ts", "app/package.json"],
    ],
    [
      "worker",
      "python",
      [
        "app/src/billing_p/handler.py",
        "app/tests/test_handler.py",
        "app/pyproject.toml",
        "app/project.json",
      ],
    ],
  ];

  for (const [kind, lang, appFiles] of combinations) {
    it(`creates a ${kind} in ${lang} with its infra and README`, async () => {
      const tree = await billing();
      await projectGenerator(tree, {
        domain: "billing",
        name: "p",
        kind,
        lang,
        ...(kind === "worker" ? { event: "InvoicePaid" } : {}),
      });
      for (const file of [
        "README.md",
        "infra/main.ts",
        "infra/package.json",
        "infra/tsconfig.json",
        "infra/vitest.config.ts",
        "infra/src/stack.ts",
        "infra/src/stack.test.ts",
        ...appFiles,
      ]) {
        expect(tree.exists(`${root("p")}/${file}`), file).toBe(true);
      }
      expect(read(tree, `${root("p")}/README.md`)).toContain("## Well-Architected notes");
      expect(readJson(tree, `${root("p")}/infra/package.json`)).toMatchObject({
        name: "@billing/p-infra",
        nx: {
          name: "p-infra",
          tags: ["domain:billing", "type:project"],
          implicitDependencies: ["p"],
        },
      });
      expect(read(tree, `${root("p")}/infra/main.ts`)).toContain(
        'launchwayApp({ config, domain: "billing", project: "p", build })',
      );
      // The Launchway packages and the repository's config, as this repository develops them.
      expect(readJson(tree, `${root("p")}/infra/package.json`)).toMatchObject({
        dependencies: {
          "@launchway/cdk-patterns": "catalog:",
          "@platform/config": "workspace:*",
        },
      });
      expect(
        readJson<{ references: { path: string }[] }>(tree, `${root("p")}/infra/tsconfig.json`)
          .references,
      ).toEqual(
        expect.arrayContaining([
          { path: "../../../../../packages/cdk-patterns" },
          { path: "../../../../../platform/config" },
        ]),
      );
      const app = lang === "ts" ? "package.json" : "project.json";
      const appJson = readJson<{
        name: string;
        nx?: { name: string; tags: string[] };
        tags?: string[];
      }>(tree, `${root("p")}/app/${app}`);
      expect(appJson.nx?.name ?? appJson.name).toBe("p");
      expect(appJson.nx?.tags ?? appJson.tags).toEqual(["domain:billing", "type:project"]);
    });
  }

  it("mounts an API at /<domain>/<project> with an authenticated route and its OpenAPI file", async () => {
    const tree = await billing();
    await projectGenerator(tree, {
      domain: "billing",
      name: "invoice-api",
      kind: "api",
      lang: "ts",
    });
    const stack = read(tree, `${root("invoice-api")}/infra/src/stack.ts`);
    expect(stack).toContain('new ProjectApi(stack, "Api", { basePath: "billing/invoice-api" })');
    expect(stack).toContain('api.addRoute("GET", "/health", getHealth);');
    expect(stack).not.toContain("public:");
    const openapi = read(tree, `${root("invoice-api")}/app/openapi.yaml`);
    expect(openapi).toContain("- url: https://api.example.com/billing/invoice-api");
    expect(openapi).toContain("  /health:");
    expect(readJson(tree, `${root("invoice-api")}/infra/package.json`)).toMatchObject({
      dependencies: { yaml: "catalog:" },
    });
  });

  it("subscribes a worker to its event through the contracts' constants", async () => {
    const tree = await billing();
    await projectGenerator(tree, {
      domain: "billing",
      name: "receipts",
      kind: "worker",
      lang: "python",
      event: "InvoicePaid",
    });
    const stack = read(tree, `${root("receipts")}/infra/src/stack.ts`);
    expect(stack).toContain('import { INVOICE_PAID } from "@billing/contracts";');
    expect(stack).toContain('name: "invoice-paid",');
    expect(stack).toContain("target: { queue: worker.queue },");
    expect(stack).toContain(
      'pythonCode(APP, "billing-receipts", "billing_receipts.handler.handle")',
    );
    const pyproject = read(tree, `${root("receipts")}/app/pyproject.toml`);
    expect(pyproject).toContain('"billing-contracts",');
    expect(pyproject).toContain("billing-contracts = { workspace = true }");
    expect(read(tree, `${root("receipts")}/app/tests/test_handler.py`)).toContain(
      'DETAIL: dict[str, Any] = {"id": "id-1", "occurredAt": "2026-12-01T10:00:00Z"}',
    );
    expect(read(tree, `${root("receipts")}/infra/tsconfig.json`)).toContain(
      '{ "path": "../../../libs/contracts" }',
    );
  });

  it("subscribes a worker to another domain's event through that domain's contracts", async () => {
    const tree = await billing();
    await projectGenerator(tree, {
      domain: "billing",
      name: "order-invoicer",
      kind: "worker",
      lang: "ts",
      event: "orders/OrderCreated",
    });
    const project = root("order-invoicer");
    expect(read(tree, `${project}/infra/src/stack.ts`)).toContain('name: "orders-order-created",');
    expect(readJson(tree, `${project}/app/package.json`)).toMatchObject({
      dependencies: { "@orders/contracts": "workspace:*" },
    });
    expect(read(tree, `${project}/app/tsconfig.json`)).toContain(
      '"../../../../orders/libs/contracts"',
    );
    // The example satisfies the schema's pattern (^[A-Z]{3}$).
    expect(read(tree, `${project}/app/src/index.test.ts`)).toContain(
      'const DETAIL = {"orderId":"orderId-1","total":{"amountMinor":1,"currency":"AAA"}};',
    );
  });

  it("registers the project in tsconfig.json or the uv workspace, and in the domain guide", async () => {
    const tree = await billing();
    await projectGenerator(tree, {
      domain: "billing",
      name: "invoice-api",
      kind: "api",
      lang: "ts",
    });
    await projectGenerator(tree, {
      domain: "billing",
      name: "receipts",
      kind: "worker",
      lang: "python",
      event: "InvoicePaid",
    });
    const references = readJson<{ references: { path: string }[] }>(
      tree,
      "tsconfig.json",
    ).references.map((reference) => reference.path);
    expect(references).toEqual(
      expect.arrayContaining([
        "./domains/billing/projects/invoice-api/infra",
        "./domains/billing/projects/invoice-api/app",
        "./domains/billing/projects/receipts/infra",
      ]),
    );
    expect(references).not.toContain("./domains/billing/projects/receipts/app");
    expect(read(tree, "pyproject.toml")).toContain('  "domains/billing/projects/receipts/app",\n]');
    const guide = read(tree, "domains/billing/AGENTS.md");
    expect(guide).not.toContain("| None yet |");
    expect(guide).toContain(
      "| [`invoice-api`](projects/invoice-api/README.md) (TypeScript) | REST API under `/billing/invoice-api` |",
    );
    expect(guide).toContain(
      "| [`receipts`](projects/receipts/README.md) (Python) | Handles `InvoicePaid` from `billing.invoice-api` |",
    );
  });

  it("explains what is wrong with the options", async () => {
    const tree = await billing();
    const base = { domain: "billing", name: "w", kind: "worker", lang: "ts" } as const;
    await expect(projectGenerator(tree, base)).rejects.toThrow(
      "pnpm new event billing <EventName>",
    );
    await expect(projectGenerator(tree, { ...base, event: "InvoiceVoided" })).rejects.toThrow(
      "The billing domain has no event InvoiceVoided",
    );
    await expect(projectGenerator(tree, { ...base, event: "nowhere/X" })).rejects.toThrow(
      'Unknown domain "nowhere"',
    );
    await expect(
      projectGenerator(tree, { ...base, kind: "api", event: "InvoicePaid" }),
    ).rejects.toThrow("--event is only for --kind worker");
    await expect(projectGenerator(tree, { ...base, domain: "nowhere" })).rejects.toThrow(
      "Create it with `pnpm new domain nowhere`",
    );
    await expect(projectGenerator(tree, { ...base, name: "infra" })).rejects.toThrow("reserved");
    await expect(projectGenerator(tree, { ...base, name: "Bad_Name" })).rejects.toThrow(
      "Invalid project name",
    );
    await expect(
      projectGenerator(tree, { ...base, kind: "batch" as Kind, event: "InvoicePaid" }),
    ).rejects.toThrow('Unknown --kind "batch"');
    // Nx project names are unique across domains.
    await expect(
      projectGenerator(tree, { ...base, name: "orders-api", kind: "api" }),
    ).rejects.toThrow('The Nx project name "orders-api" is already taken');
  });

  it("puts the description in the README and openapi.yaml", async () => {
    const tree = await billing();
    await projectGenerator(tree, {
      domain: "billing",
      name: "invoice-api",
      kind: "api",
      lang: "python",
      description: 'Issues invoices: "drafts" and final ones.',
    });
    expect(read(tree, `${root("invoice-api")}/README.md`)).toMatch(
      /^# invoice-api\n\nIssues invoices: "drafts" and final ones\.\n\nA REST API/,
    );
    expect(read(tree, `${root("invoice-api")}/app/openapi.yaml`)).toContain(
      'description: "Issues invoices: \\"drafts\\" and final ones. Every call is signed',
    );
  });

  it("refuses an existing project", async () => {
    const tree = await billing();
    await projectGenerator(tree, {
      domain: "billing",
      name: "invoice-api",
      kind: "api",
      lang: "ts",
    });
    await expect(
      projectGenerator(tree, {
        domain: "billing",
        name: "invoice-api",
        kind: "api",
        lang: "python",
      }),
    ).rejects.toThrow("already exists");
  });
});

describe("pythonLiteral", () => {
  it("writes JSON values as Python", () => {
    expect(pythonLiteral({ a: [1, "x", true, false, null], b: {} })).toBe(
      '{"a": [1, "x", True, False, None], "b": {}}',
    );
  });
});

describe("costNotice", () => {
  it("states the alarms and their price, and that agents ask first", () => {
    expect(costNotice("api")).toMatch(/adds 2 CloudWatch alarms per environment/);
    expect(costNotice("worker")).toMatch(/adds 3 CloudWatch alarms per environment/);
    expect(costNotice("worker")).toMatch(
      /\$0\.10 a month each\. An agent tells the person and gets a clear yes/,
    );
  });
});

describe("COMPUTE_NOTICE", () => {
  it("says where the compute is set and how to change it", () => {
    expect(COMPUTE_NOTICE).toMatch(/launchway\.compute in infra\/package\.json/);
    expect(COMPUTE_NOTICE).toMatch(/pnpm release:compute/);
  });
});
