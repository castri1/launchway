// The `launchway` MCP server (stdio): read-only questions about the repository, answered from
// docs/catalog/catalog.json. The file is read on every call, so `pnpm knowledge` takes effect
// without restarting the server. Registered in the repository's .mcp.json.
import { readFileSync } from "node:fs";
import path from "node:path";
import { findRepoRoot } from "@launchway/config";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import type { Catalog } from "./catalog.ts";
import { describeProject, findEvent, listDomains, search, whoOwns } from "./query.ts";
import { CATALOG_JSON } from "./render.ts";

export interface ServerOptions {
  readonly repoRoot: string;
  /** Defaults to docs/catalog/catalog.json in the repository. */
  readonly catalogFile?: string;
}

const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const;

/** This package's version (Launchway's, in lockstep), from its package.json, one folder up from src/ and dist/. */
function ownVersion(): string {
  const manifest = JSON.parse(
    readFileSync(path.join(import.meta.dirname, "..", "package.json"), "utf8"),
  ) as { version: string };
  return manifest.version;
}

export function createServer(options: ServerOptions): McpServer {
  const catalogFile = options.catalogFile ?? path.join(options.repoRoot, CATALOG_JSON);
  const server = new McpServer({ name: "launchway", version: ownVersion() });

  const answer = (compute: (catalog: Catalog) => unknown) => {
    let catalog: Catalog;
    try {
      catalog = JSON.parse(readFileSync(catalogFile, "utf8")) as Catalog;
    } catch (error) {
      return failure(
        `Cannot read ${catalogFile}: ${(error as Error).message}. Run \`pnpm knowledge\` at the repository root.`,
      );
    }
    try {
      return {
        content: [{ type: "text" as const, text: JSON.stringify(compute(catalog), null, 2) }],
      };
    } catch (error) {
      return failure((error as Error).message);
    }
  };

  server.registerTool(
    "list_domains",
    {
      title: "List domains",
      description:
        "Lists the repository's business domains with their projects (name, language, folder), libraries, contract events, docs, and feature flags (value per environment, and the projects that read them). Start here to find your way.",
      annotations: READ_ONLY,
    },
    () => answer((catalog) => listDomains(catalog)),
  );

  server.registerTool(
    "describe_project",
    {
      title: "Describe a project",
      description:
        "Everything the catalog knows about one project: language, folder, owners, Nx names, HTTP routes with public paths, events published and consumed, subscriptions, Lambda functions, data stores and who accesses them, alarms, accepted cdk-nag findings (suppress()) with the file that declares each, feature flags (a domain's infra: the flags it deploys and who reads them; other projects: the flags their functions may read, with values per environment), and Nx dependencies.",
      inputSchema: {
        name: z
          .string()
          .describe(
            "Project name such as orders-api, domain/name, or an Nx name such as orders-api-infra",
          ),
      },
      annotations: READ_ONLY,
    },
    ({ name }) => answer((catalog) => describeProject(catalog, name)),
  );

  server.registerTool(
    "find_event",
    {
      title: "Find an event",
      description:
        "An event on the shared bus by name (such as OrderCreated): its JSON Schema file, source, the projects that publish it and the subscriptions that consume it.",
      inputSchema: { name: z.string().describe("Event name (detail-type), such as OrderCreated") },
      annotations: READ_ONLY,
    },
    ({ name }) => answer((catalog) => findEvent(catalog, name)),
  );

  server.registerTool(
    "who_owns",
    {
      title: "Who owns a path",
      description:
        "Who owns a file or folder: the CODEOWNERS owners (last matching rule) and the domain, project (and app/infra part) or library it belongs to.",
      inputSchema: {
        path: z.string().describe("Repository-relative (or absolute) path to a file or folder"),
      },
      annotations: READ_ONLY,
    },
    ({ path: file }) => answer((catalog) => whoOwns(catalog, file, options.repoRoot)),
  );

  server.registerTool(
    "search",
    {
      title: "Search the catalog",
      description:
        "Case-insensitive substring search over domains, projects, libraries, HTTP routes (such as 'POST /orders'), events, functions, data stores, subscriptions, suppressed rules, and feature flags (name and description).",
      inputSchema: { query: z.string().min(1).describe("Text to look for") },
      annotations: READ_ONLY,
    },
    ({ query }) => answer((catalog) => search(catalog, query)),
  );

  return server;
}

function failure(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

if (import.meta.main) {
  // The repository the client starts the server in (.mcp.json is at its root).
  const repoRoot = findRepoRoot(process.cwd());
  await createServer({ repoRoot }).connect(new StdioServerTransport());
}
