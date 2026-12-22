// Reads the operations of an OpenAPI document. Paths are relative to the document's first
// server URL, which in this repository is the project's base path on the API address.
import { parse } from "yaml";

export interface OpenApiOperation {
  readonly method: string;
  readonly relativePath: string;
  readonly operationId: string | null;
  readonly summary: string | null;
}

export interface OpenApiDocument {
  readonly operations: OpenApiOperation[];
  /** Path of the first server URL, such as `/orders`, or null if there is none. */
  readonly serverPath: string | null;
}

const METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];

export function readOpenApi(text: string): OpenApiDocument {
  const document = parse(text) as {
    servers?: { url?: string }[];
    paths?: Record<string, Record<string, { operationId?: string; summary?: string }>>;
  } | null;
  const operations: OpenApiOperation[] = [];
  for (const [relativePath, item] of Object.entries(document?.paths ?? {})) {
    for (const method of METHODS) {
      const operation = item?.[method];
      if (!operation) continue;
      operations.push({
        method: method.toUpperCase(),
        relativePath,
        operationId: operation.operationId ?? null,
        summary: operation.summary ?? null,
      });
    }
  }
  const url = document?.servers?.[0]?.url;
  let serverPath: string | null = null;
  if (typeof url === "string") {
    try {
      serverPath = new URL(url, "https://placeholder.invalid").pathname.replace(/\/+$/, "") || "/";
    } catch {
      serverPath = null;
    }
  }
  return { operations, serverPath };
}
