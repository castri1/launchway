// Questions agents ask of the catalog. The MCP server (mcp.ts) exposes each one as a tool.
import path from "node:path";
import type { Catalog, Edge, EventInfo, Library, Project } from "./catalog.ts";
import { matchCodeowners } from "./codeowners.ts";

export class NotFoundError extends Error {}

export function listDomains(catalog: Catalog) {
  return catalog.domains.map((domain) => ({
    name: domain.name,
    folder: domain.folder,
    owners: domain.owners,
    docs: domain.docs,
    projects: catalog.projects
      .filter((p) => p.domain === domain.name)
      .map((p) => ({ name: p.name, language: p.language, folder: p.folder })),
    libraries: domain.libraries,
    events: domain.contracts?.events ?? [],
    flagsFile: domain.flagsFile,
    flags: domain.flags,
    flagReaders: domain.flagReaders,
  }));
}

/** A project by name (`orders-api`), `domain/name`, or one of its Nx project names. */
export function describeProject(catalog: Catalog, name: string) {
  const project = findProject(catalog, name);
  const domain = catalog.domains.find((d) => d.name === project.domain);
  const flagsOf = (domainName: string) =>
    catalog.domains.find((d) => d.name === domainName)?.flags ?? [];
  // The domain's infra deploys its flags; show them with the functions that read them.
  const definesFlags =
    domain && project.folder === `${domain.folder}/infra` && domain.flags.length > 0
      ? {
          file: domain.flagsFile,
          flags: domain.flags,
          readers: catalog.projects.flatMap((p) =>
            p.readsFlags
              .filter((read) => read.domain === domain.name)
              .map((read) => ({ project: p.name, functions: read.functions })),
          ),
        }
      : undefined;
  return {
    ...project,
    readsFlags: project.readsFlags.map((read) => ({ ...read, flags: flagsOf(read.domain) })),
    ...(definesFlags ? { definesFlags } : {}),
    eventsOut: catalog.edges.filter((e) => e.producer === project.name),
    eventsIn: catalog.edges.filter((e) => e.consumer === project.name),
    warnings: catalog.warnings.filter(
      (w) => w.startsWith(`${project.name}:`) || w.includes(` ${project.name} `),
    ),
  };
}

/** Events with this name (case-insensitive), with their schema, producers and consumers. */
export function findEvent(catalog: Catalog, name: string): (EventInfo & { edges: Edge[] })[] {
  const wanted = name.trim().toLowerCase();
  const found = catalog.events.filter(
    (e) => e.name.toLowerCase() === wanted || `${e.source}/${e.name}`.toLowerCase() === wanted,
  );
  if (found.length === 0) {
    const close = catalog.events
      .filter((e) => e.name.toLowerCase().includes(wanted))
      .map((e) => e.name);
    throw new NotFoundError(
      `No event named "${name}". ${close.length > 0 ? `Did you mean: ${close.join(", ")}? ` : ""}Known events: ${catalog.events.map((e) => e.name).join(", ") || "none"}.`,
    );
  }
  return found.map((event) => ({
    ...event,
    edges: catalog.edges.filter((e) => e.event === event.name && e.source === event.source),
  }));
}

/** Who owns a file or folder: CODEOWNERS owners, and the project, library or domain it is in. */
export function whoOwns(catalog: Catalog, file: string, repoRoot?: string) {
  let relative = file.trim();
  if (repoRoot && path.isAbsolute(relative)) relative = path.relative(repoRoot, relative);
  relative = relative
    .split(path.sep)
    .join("/")
    .replace(/^\.?\/+/, "");
  const rule = matchCodeowners(catalog.codeowners, relative);
  const inside = (folder: string) => relative === folder || relative.startsWith(`${folder}/`);
  const project = longest(catalog.projects.filter((p) => inside(p.folder)));
  const library = longest(catalog.libraries.filter((l) => inside(l.folder)));
  const domain = catalog.domains.find((d) => inside(d.folder));
  let part: string | null = null;
  if (project) {
    const rest = relative.slice(project.folder.length + 1).split("/")[0] ?? "";
    part = ["app", "infra", "migrations"].includes(rest) ? rest : null;
  }
  return {
    path: relative,
    owners: rule?.owners ?? [],
    codeownersRule: rule?.pattern ?? null,
    domain: domain?.name ?? project?.domain ?? null,
    project: project ? { name: project.name, part, owners: project.owners } : null,
    library: library ? { name: library.name, kind: library.kind, scope: library.scope } : null,
    note:
      (rule?.owners.length ?? 0) === 0
        ? "No CODEOWNERS rule names an owner for this path: any reviewer with write access can approve it."
        : undefined,
  };
}

export interface SearchHit {
  readonly kind: string;
  readonly name: string;
  readonly project?: string;
  readonly detail?: string;
}

/** Case-insensitive substring search over names, routes, events, functions, stores and flags. */
export function search(catalog: Catalog, query: string, limit = 50): SearchHit[] {
  const q = query.trim().toLowerCase();
  if (q === "") return [];
  const hits: SearchHit[] = [];
  const add = (hit: SearchHit, ...texts: (string | null | undefined)[]) => {
    if (texts.some((t) => t?.toLowerCase().includes(q))) hits.push(hit);
  };
  for (const d of catalog.domains) {
    add({ kind: "domain", name: d.name, detail: d.folder }, d.name);
    for (const f of d.flags) {
      const values = Object.entries(f.environments)
        .map(([env, on]) => `${env} ${on ? "on" : "off"}`)
        .join(", ");
      add(
        {
          kind: "flag",
          name: f.name,
          project: `${d.name}-infra`,
          detail: `domain ${d.name}; ${values || "no environment"}; read by ${d.flagReaders.join(", ") || "none"}${f.description ? `. ${f.description}` : ""}`,
        },
        f.name,
        f.description,
      );
    }
  }
  for (const p of catalog.projects) {
    add(
      { kind: "project", name: p.name, detail: `${p.domain}, ${p.language}, ${p.folder}` },
      p.name,
      p.folder,
      p.nx.app,
      p.nx.infra,
    );
    for (const r of p.routes) {
      add(
        {
          kind: "route",
          name: `${r.method} ${r.path}`,
          project: p.name,
          detail: r.summary ?? undefined,
        },
        `${r.method} ${r.path}`,
        r.operationId,
        r.summary,
      );
    }
    for (const f of p.functions) {
      add(
        { kind: "function", name: f.id, project: p.name, detail: f.description ?? undefined },
        f.id,
        f.handler,
        f.description,
      );
    }
    for (const s of p.stores) {
      add({ kind: "store", name: s.id, project: p.name, detail: s.type }, s.id, s.type);
    }
    for (const s of p.subscriptions) {
      add(
        {
          kind: "subscription",
          name: s.name,
          project: p.name,
          detail: s.events.map((e) => `${e.source}/${e.detailType ?? "*"}`).join(", "),
        },
        s.name,
      );
    }
    for (const s of p.suppressions) {
      add(
        {
          kind: "suppression",
          name: s.rule,
          project: p.name,
          detail: `${s.resource}: ${s.reason}`,
        },
        s.rule,
      );
    }
  }
  for (const l of catalog.libraries) {
    add({ kind: "library", name: l.name, detail: `${l.kind}, ${l.folder}` }, l.name, l.folder);
  }
  for (const e of catalog.events) {
    add(
      {
        kind: "event",
        name: e.name,
        detail: `source ${e.source ?? "?"}, producers: ${e.producers.join(", ") || "none"}, consumers: ${e.consumers.map((c) => c.project).join(", ") || "none"}`,
      },
      e.name,
      e.source,
      e.schema,
    );
  }
  return hits.slice(0, limit);
}

function findProject(catalog: Catalog, name: string): Project {
  const wanted = name.trim();
  const project = catalog.projects.find(
    (p) =>
      p.name === wanted ||
      `${p.domain}/${p.name}` === wanted ||
      p.nx.app === wanted ||
      p.nx.infra === wanted ||
      p.folder === wanted.replace(/\/+$/, ""),
  );
  if (!project) {
    throw new NotFoundError(
      `No project named "${name}". Projects: ${catalog.projects.map((p) => `${p.domain}/${p.name}`).join(", ") || "none"}.`,
    );
  }
  return project;
}

function longest<T extends Project | Library>(items: T[]): T | undefined {
  return items.sort((a, b) => b.folder.length - a.folder.length)[0];
}
