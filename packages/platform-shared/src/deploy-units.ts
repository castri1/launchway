/**
 * The deploy units: the CDK apps that each get their own pipeline in the devops account
 * (design.md section 6). They are found by folder, so adding a project, a domain's `infra/` or a
 * site is enough to give it a pipeline:
 *
 * - `domains/<domain>/projects/<project>/infra`: a project
 * - `domains/<domain>/infra`: resources a whole domain shares
 * - `sites/<site>`: a site
 * - `platform/pipelines`: the pipelines themselves
 *
 * `platform/accounts` is never one: a person deploys it from a laptop.
 *
 * A unit may choose the compute its pipeline steps run on, over the repository's default
 * (`pipelines.compute` in platform/config), in its own package.json:
 * `"launchway": { "compute": { "build"?: <compute>, "deploy"?: <compute> } }`.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { isPipelineCompute, type PipelineCompute, pipelineComputes } from "@launchway/config";

export type DeployUnitKind = "project" | "domain-infra" | "site" | "pipelines";

export interface DeployUnit {
  /**
   * The Nx project name of the CDK app that is synthesized and deployed, such as
   * `orders-api-infra`. It is also the name of the unit's CodePipeline.
   */
  readonly name: string;
  /** The folder, relative to the repository root, with `/` separators. */
  readonly root: string;
  readonly kind: DeployUnitKind;
  /** The domain, for `project` and `domain-infra` units. */
  readonly domain?: string;
  /**
   * The unit's own choice of pipeline compute, from `launchway.compute` in its package.json, for
   * the steps it names; the others use `pipelines.compute` of platform/config. Absent when the
   * unit names none.
   */
  readonly compute?: DeployUnitCompute;
}

/** A unit's override of the pipeline compute: `build` for the Build action, `deploy` for every deploy action. */
export interface DeployUnitCompute {
  readonly build?: PipelineCompute;
  readonly deploy?: PipelineCompute;
}

/** The steps a unit can choose the compute of. */
const COMPUTE_STEPS = ["build", "deploy"] as const;

/** CodePipeline's rule for pipeline names. */
const PIPELINE_NAME = /^[A-Za-z0-9.@\-_]+$/;
const PIPELINE_NAME_MAX = 100;

/** Finds every deploy unit in the repository, sorted by name. */
export function findDeployUnits(repoRoot: string): DeployUnit[] {
  const found: { root: string; kind: DeployUnitKind; domain?: string }[] = [];

  for (const domain of folders(repoRoot, "domains")) {
    for (const project of folders(repoRoot, `domains/${domain}/projects`)) {
      const root = `domains/${domain}/projects/${project}/infra`;
      if (isFolder(repoRoot, root)) found.push({ root, kind: "project", domain });
    }
    const domainInfra = `domains/${domain}/infra`;
    if (isFolder(repoRoot, domainInfra)) {
      found.push({ root: domainInfra, kind: "domain-infra", domain });
    }
  }
  for (const site of folders(repoRoot, "sites")) {
    found.push({ root: `sites/${site}`, kind: "site" });
  }
  if (isFolder(repoRoot, "platform/pipelines")) {
    found.push({ root: "platform/pipelines", kind: "pipelines" });
  }

  const units: DeployUnit[] = found.map((unit) => {
    const name = nxProjectName(repoRoot, unit.root, unit.kind);
    const compute = unitCompute(repoRoot, unit.root);
    return { name, ...unit, ...(compute === undefined ? {} : { compute }) };
  });

  const byName = new Map<string, DeployUnit>();
  for (const unit of units) {
    const other = byName.get(unit.name);
    if (other !== undefined) {
      throw new Error(
        `${other.root} and ${unit.root} have the same Nx project name "${unit.name}", so their pipelines would have the same name. Fix: give one of them another name ("nx": { "name": … } in its package.json).`,
      );
    }
    byName.set(unit.name, unit);
  }

  return units.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * The Nx project name of a folder, read as Nx reads it: `name` in project.json wins, then
 * `nx.name` in package.json, then the package name. Throws when the folder has no Nx project or
 * the name cannot be a CodePipeline name.
 */
export function nxProjectName(repoRoot: string, root: string, kind: DeployUnitKind): string {
  const projectJson = readJson(repoRoot, `${root}/project.json`);
  const packageJson = readJson(repoRoot, `${root}/package.json`);
  if (projectJson === undefined && packageJson === undefined) {
    throw new Error(
      `${root} is a ${describeKind(kind)} by its folder, but it is not an Nx project: it has no package.json or project.json. Fix: add a package.json with "nx": { "name": … } (see domains/orders/projects/orders-api/infra for an example), or remove the folder.`,
    );
  }

  const name =
    stringField(projectJson, "name") ??
    stringField(objectField(packageJson, "nx"), "name") ??
    stringField(packageJson, "name");
  if (name === undefined) {
    throw new Error(
      `${root} has no Nx project name. Fix: set "nx": { "name": … } in its package.json, or "name" in its project.json.`,
    );
  }

  if (!PIPELINE_NAME.test(name) || name.length > PIPELINE_NAME_MAX) {
    throw new Error(
      `${root}: the Nx project name "${name}" cannot be a CodePipeline name, which allows only letters, digits and . @ - _ and at most ${PIPELINE_NAME_MAX} characters. Fix: set "nx": { "name": … } in its package.json to a name such as ${suggestName(root)}.`,
    );
  }
  return name;
}

/**
 * A unit's choice of pipeline compute, from `launchway.compute` in its package.json, or undefined
 * when it makes none. Throws, naming the file and the valid values, when `launchway` holds
 * anything but `compute`, or `compute` anything but `build` and `deploy` set to a compute name of
 * platform/config (`pipelineComputes`).
 */
export function unitCompute(repoRoot: string, root: string): DeployUnitCompute | undefined {
  const file = `${root}/package.json`;
  const launchway = readJson(repoRoot, file)?.launchway;
  if (launchway === undefined) return undefined;
  const fix = `Fix: set "launchway": { "compute": { "build"?: …, "deploy"?: … } } with one of ${pipelineComputes.join(", ")} (platform/pipelines/README.md, "Compute").`;
  if (!isObject(launchway)) {
    throw new Error(`${file}: "launchway" must be an object. ${fix}`);
  }
  for (const key of Object.keys(launchway)) {
    if (key !== "compute") {
      throw new Error(`${file}: "launchway.${key}" is not a Launchway setting. ${fix}`);
    }
  }
  const compute = launchway.compute;
  if (compute === undefined) return undefined;
  if (!isObject(compute)) {
    throw new Error(`${file}: "launchway.compute" must be an object. ${fix}`);
  }
  const choice: { build?: PipelineCompute; deploy?: PipelineCompute } = {};
  for (const [key, value] of Object.entries(compute)) {
    if (!(COMPUTE_STEPS as readonly string[]).includes(key)) {
      throw new Error(
        `${file}: "launchway.compute.${key}" is not a pipeline step; only "build" and "deploy" are. ${fix}`,
      );
    }
    if (!isPipelineCompute(value)) {
      throw new Error(
        `${file}: "launchway.compute.${key}" is ${JSON.stringify(value)}, which is not a pipeline compute. Use one of: ${pipelineComputes.join(", ")}.`,
      );
    }
    choice[key as (typeof COMPUTE_STEPS)[number]] = value;
  }
  return Object.keys(choice).length === 0 ? undefined : choice;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describeKind(kind: DeployUnitKind): string {
  switch (kind) {
    case "project":
      return "project's infra";
    case "domain-infra":
      return "domain's infra";
    case "site":
      return "site";
    case "pipelines":
      return "pipelines app";
  }
}

function suggestName(root: string): string {
  const parts = root.split("/");
  const last = parts.at(-1) ?? root;
  const name = last === "infra" && parts.length > 1 ? `${parts.at(-2)}-infra` : last;
  return name.replace(/[^A-Za-z0-9.@\-_]/g, "-").slice(0, PIPELINE_NAME_MAX);
}

/** The subfolders of a folder, without hidden ones and node_modules; none if it is missing. */
function folders(repoRoot: string, relative: string): string[] {
  const absolute = path.join(repoRoot, relative);
  if (!existsSync(absolute)) return [];
  return readdirSync(absolute, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => !name.startsWith(".") && name !== "node_modules")
    .sort();
}

function isFolder(repoRoot: string, relative: string): boolean {
  return statSync(path.join(repoRoot, relative), { throwIfNoEntry: false })?.isDirectory() ?? false;
}

function readJson(repoRoot: string, relative: string): Record<string, unknown> | undefined {
  const absolute = path.join(repoRoot, relative);
  if (!existsSync(absolute)) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(absolute, "utf8"));
  } catch (error) {
    throw new Error(`${relative} is not valid JSON: ${(error as Error).message}`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${relative} must hold a JSON object.`);
  }
  return value as Record<string, unknown>;
}

function objectField(
  value: Record<string, unknown> | undefined,
  key: string,
): Record<string, unknown> | undefined {
  const field = value?.[key];
  return typeof field === "object" && field !== null && !Array.isArray(field)
    ? (field as Record<string, unknown>)
    : undefined;
}

function stringField(value: Record<string, unknown> | undefined, key: string): string | undefined {
  const field = value?.[key];
  return typeof field === "string" && field !== "" ? field : undefined;
}
