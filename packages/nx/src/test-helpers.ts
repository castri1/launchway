/**
 * An in-memory repository for the generators' tests: the root files they update and a small
 * `orders` domain shaped like the real one (contracts with OrderCreated, one project).
 */
import type { Tree } from "@nx/devkit";
import { createTreeWithEmptyWorkspace } from "@nx/devkit/testing";

export const PYPROJECT = `[tool.uv]
required-version = ">=0.13"

[tool.uv.workspace]
# Listed one by one: uv rejects a glob that matches a folder without pyproject.toml.
members = [
  "libs/py/common",
  "domains/orders/libs/contracts/python",
]

[tool.ruff.lint.isort]
known-first-party = ["launchway_*", "orders_*"]
`;

export const CODEOWNERS = `# CODEOWNERS
/platform/                          @acme-platform
/tools/                             @acme-platform

# Anything named like IAM, WAF or network, anywhere in the repository.
*iam*                               @acme-platform
`;

export const ORDER_CREATED = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "OrderCreated",
  "x-launchway-source": "orders.orders-api",
  "x-launchway-detail-type": "OrderCreated",
  type: "object",
  required: ["orderId", "total"],
  properties: {
    orderId: { type: "string", minLength: 1 },
    total: {
      type: "object",
      required: ["amountMinor", "currency"],
      properties: {
        amountMinor: { type: "integer", minimum: 0 },
        currency: { type: "string", pattern: "^[A-Z]{3}$" },
      },
    },
  },
};

const ORDERS_AGENTS = `# orders domain

| Project | What it does |
|---|---|
| [\`orders-api\`](projects/orders-api/README.md) (TypeScript) | REST API under \`/orders\` |

## Contracts
`;

const ORDERS_INIT = `"""Event contracts of the orders domain."""

from orders_contracts.generated.order_created import (
    ORDER_CREATED_DETAIL_TYPE,
    ORDER_CREATED_SOURCE,
    OrderCreated,
    Total,
)

__all__ = ["ORDER_CREATED_DETAIL_TYPE", "ORDER_CREATED_SOURCE", "OrderCreated", "Total"]
`;

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/** The repository the tests start from. */
export function repository(): Tree {
  const tree = createTreeWithEmptyWorkspace();
  tree.write("pyproject.toml", PYPROJECT);
  tree.write("tsconfig.json", json({ files: [], references: [{ path: "./packages/common" }] }));
  tree.write(".github/CODEOWNERS", CODEOWNERS);
  tree.write("libs/py/common/pyproject.toml", `[project]\nname = "launchway-common"\n`);
  tree.write("packages/common/package.json", json({ name: "@launchway/common" }));
  tree.write("packages/cdk-patterns/package.json", json({ name: "@launchway/cdk-patterns" }));

  const orders = "domains/orders";
  tree.write(`${orders}/AGENTS.md`, ORDERS_AGENTS);
  tree.write(
    `${orders}/libs/contracts/package.json`,
    json({ name: "@orders/contracts", nx: { tags: ["domain:orders", "type:contracts"] } }),
  );
  tree.write(`${orders}/libs/contracts/events/order-created.schema.json`, json(ORDER_CREATED));
  tree.write(
    `${orders}/libs/contracts/src/index.ts`,
    'export { ORDER_CREATED, type OrderCreated, orderCreatedSchema } from "./generated/order-created.ts";\n',
  );
  tree.write(
    `${orders}/libs/contracts/python/pyproject.toml`,
    `[project]\nname = "orders-contracts"\n`,
  );
  tree.write(
    `${orders}/libs/contracts/python/project.json`,
    json({ name: "orders-contracts", tags: ["domain:orders", "type:contracts"] }),
  );
  tree.write(`${orders}/libs/contracts/python/src/orders_contracts/__init__.py`, ORDERS_INIT);
  tree.write(
    `${orders}/projects/orders-api/app/package.json`,
    json({ name: "@orders/orders-api", nx: { name: "orders-api" } }),
  );
  tree.write(
    `${orders}/projects/orders-api/infra/package.json`,
    json({ name: "@orders/orders-api-infra", nx: { name: "orders-api-infra" } }),
  );
  return tree;
}

export function read(tree: Tree, file: string): string {
  const text = tree.read(file, "utf-8");
  if (text === null) throw new Error(`${file} was not written`);
  return text;
}

export function readJson<T = Record<string, unknown>>(tree: Tree, file: string): T {
  return JSON.parse(read(tree, file)) as T;
}
