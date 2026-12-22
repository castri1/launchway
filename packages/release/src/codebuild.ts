/**
 * What `pnpm release:compute` reads from CodeBuild in the devops account: the pipeline steps'
 * projects and their builds. Read-only: BatchGetProjects, ListBuildsForProject and BatchGetBuilds,
 * nothing else.
 *
 * It calls the AWS CLI through the platform's `CommandRunner` (as `callerIdentity` does), because
 * `@aws-sdk/client-codebuild` is not in the pnpm catalog. `CodeBuildReader` is the seam: an SDK
 * implementation can replace `cliCodeBuild` without changing the report.
 */
import type { CommandRunner } from "@launchway/platform-shared";
import { isAccessDenied, isSignInError } from "./codepipeline.ts";
import { signInMessage } from "./session.ts";

/** A CodeBuild project's environment, as BatchGetProjects returns it. */
export interface ProjectInfo {
  readonly name: string;
  readonly type?: string;
  readonly computeType?: string;
}

/** The parts of a build record the report uses. */
export interface BuildInfo {
  readonly id: string;
  /** SUCCEEDED, FAILED, FAULT, TIMED_OUT, IN_PROGRESS or STOPPED. */
  readonly status: string;
  readonly start?: Date;
  readonly end?: Date;
  /** The environment this build ran on (it changes when the project does). */
  readonly type?: string;
  readonly computeType?: string;
  /** Seconds of the BUILD phase, when it ran. */
  readonly buildPhaseSeconds?: number;
  /** The CloudWatch Logs console link of the build's log. */
  readonly logLink?: string;
}

export interface CodeBuildReader {
  /** The projects that exist among `names`, and the names that don't. */
  projects(names: readonly string[]): Promise<{ found: ProjectInfo[]; missing: string[] }>;
  /** One page of a project's build IDs, newest first. */
  buildIds(project: string, token?: string): Promise<{ ids: string[]; next?: string }>;
  /** The builds of up to 100 IDs. */
  builds(ids: readonly string[]): Promise<BuildInfo[]>;
}

/** CodeBuild's limit on IDs or names per Batch call. */
export const BATCH_LIMIT = 100;

/** A failed AWS CLI call, with the message a person can act on. */
function cliError(profile: string, action: string, stderr: string): Error {
  const error = { message: stderr };
  if (isSignInError(error)) return new Error(signInMessage(profile));
  if (isAccessDenied(error)) {
    return new Error(
      `profile ${profile} may not call codebuild:${action} in the devops account, which this read-only report needs. Fix: use a devops profile whose role allows codebuild:BatchGetProjects, codebuild:ListBuildsForProject and codebuild:BatchGetBuilds.\n${stderr.trim()}`,
    );
  }
  return new Error(`aws codebuild ${action} failed: ${stderr.trim()}`);
}

/** A timestamp as the AWS CLI prints it: ISO 8601 (CLI v2), or epoch seconds (`cli_timestamp_format = none`). */
export function parseTime(value: unknown): Date | undefined {
  if (typeof value === "number") return new Date(value * 1000);
  if (typeof value === "string" && value !== "") {
    const asNumber = Number(value);
    const date = Number.isFinite(asNumber) ? new Date(asNumber * 1000) : new Date(value);
    return Number.isNaN(date.getTime()) ? undefined : date;
  }
  return undefined;
}

interface RawBuild {
  id?: string;
  buildStatus?: string;
  startTime?: unknown;
  endTime?: unknown;
  environment?: { type?: string; computeType?: string };
  phases?: { phaseType?: string; durationInSeconds?: number | null }[];
  logs?: { deepLink?: string };
}

export function toBuildInfo(raw: RawBuild): BuildInfo {
  const start = parseTime(raw.startTime);
  const end = parseTime(raw.endTime);
  const phase = raw.phases?.find((p) => p.phaseType === "BUILD")?.durationInSeconds;
  return {
    id: raw.id ?? "",
    status: raw.buildStatus ?? "UNKNOWN",
    ...(start !== undefined ? { start } : {}),
    ...(end !== undefined ? { end } : {}),
    ...(raw.environment?.type !== undefined ? { type: raw.environment.type } : {}),
    ...(raw.environment?.computeType !== undefined
      ? { computeType: raw.environment.computeType }
      : {}),
    ...(typeof phase === "number" ? { buildPhaseSeconds: phase } : {}),
    ...(raw.logs?.deepLink !== undefined ? { logLink: raw.logs.deepLink } : {}),
  };
}

/** The reader that runs `aws codebuild …` with the devops profile. */
export function cliCodeBuild(
  runner: CommandRunner,
  profile: string,
  region: string,
): CodeBuildReader {
  const aws = async (action: string, args: readonly string[]): Promise<unknown> => {
    const result = await runner.run(
      "aws",
      ["codebuild", action, ...args, "--profile", profile, "--region", region, "--output", "json"],
      { capture: true },
    );
    if (result.status !== 0) throw cliError(profile, action, result.stderr);
    try {
      return JSON.parse(result.stdout === "" ? "{}" : result.stdout);
    } catch {
      throw new Error(`aws codebuild ${action} printed something that is not JSON.`);
    }
  };

  return {
    async projects(names) {
      const found: ProjectInfo[] = [];
      const missing: string[] = [];
      for (let i = 0; i < names.length; i += BATCH_LIMIT) {
        const page = (await aws("batch-get-projects", [
          "--names",
          ...names.slice(i, i + BATCH_LIMIT),
        ])) as {
          projects?: { name?: string; environment?: { type?: string; computeType?: string } }[];
          projectsNotFound?: string[];
        };
        for (const project of page.projects ?? []) {
          found.push({
            name: project.name ?? "",
            ...(project.environment?.type !== undefined ? { type: project.environment.type } : {}),
            ...(project.environment?.computeType !== undefined
              ? { computeType: project.environment.computeType }
              : {}),
          });
        }
        missing.push(...(page.projectsNotFound ?? []));
      }
      return { found, missing };
    },

    async buildIds(project, token) {
      const page = (await aws("list-builds-for-project", [
        "--project-name",
        project,
        "--sort-order",
        "DESCENDING",
        "--max-items",
        String(BATCH_LIMIT),
        ...(token !== undefined ? ["--starting-token", token] : []),
      ])) as { ids?: string[]; NextToken?: string };
      return {
        ids: page.ids ?? [],
        ...(page.NextToken !== undefined ? { next: page.NextToken } : {}),
      };
    },

    async builds(ids) {
      if (ids.length === 0) return [];
      const page = (await aws("batch-get-builds", ["--ids", ...ids])) as { builds?: RawBuild[] };
      return (page.builds ?? []).map(toBuildInfo);
    },
  };
}

/**
 * A project's builds that started at or after `since`, newest first. It reads pages of IDs until
 * a page reaches builds older than `since`.
 */
export async function buildsSince(
  reader: CodeBuildReader,
  project: string,
  since: Date,
): Promise<BuildInfo[]> {
  const result: BuildInfo[] = [];
  let token: string | undefined;
  do {
    const page = await reader.buildIds(project, token);
    const builds = await reader.builds(page.ids);
    let older = false;
    for (const build of builds) {
      // A build without a start time hasn't started: it is in the window.
      if (build.start !== undefined && build.start < since) older = true;
      else result.push(build);
    }
    if (older) break;
    token = page.next;
  } while (token !== undefined);
  // BatchGetBuilds doesn't promise the order of the IDs; not started yet counts as newest.
  const time = (build: BuildInfo): number => build.start?.getTime() ?? Number.MAX_SAFE_INTEGER;
  return result.sort((a, b) => time(b) - time(a));
}
