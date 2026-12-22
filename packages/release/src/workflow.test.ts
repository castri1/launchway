/**
 * The deploy workflow (.github/workflows/deploy.yml) holds the main-branch AWS role, so it must
 * only ever run code from main: it checks out its own commit, and a manual run's inputs are data,
 * checked by a plain shell step before anything is installed or run.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { findRepoRoot } from "@launchway/config";
import { afterAll, describe, expect, it } from "vitest";
import { parse } from "yaml";

// The workflow every repository created with Launchway gets: the preset's template of it, in
// @launchway/nx, in this monorepo where both packages are developed.
const REPO_ROOT = findRepoRoot(import.meta.dirname);
const WORKFLOW = path.join(
  REPO_ROOT,
  "packages/nx/src/preset/files/.github/workflows/deploy.yml.template",
);

interface Step {
  name?: string;
  id?: string;
  uses?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
  run?: string;
  if?: string;
}

const workflow = parse(readFileSync(WORKFLOW, "utf8")) as {
  permissions: Record<string, string>;
  jobs: Record<string, { if?: string; steps: Step[] }>;
};
const job = workflow.jobs.deploy as { if?: string; steps: Step[] };
const steps = job.steps;
/** A GitHub Actions expression, as written in the workflow. */
const expression = (inner: string) => `\${{ ${inner} }}`;
const checkIndex = steps.findIndex((s) => s.id === "commits");
const check = steps[checkIndex] as Step;

describe("deploy workflow: only main's code runs with the AWS role", () => {
  it("runs only for main and checks out the workflow's own commit, never an input", () => {
    expect(job.if).toBe("github.ref == 'refs/heads/main'");
    const checkouts = steps.filter((s) => s.uses?.startsWith("actions/checkout@"));
    expect(checkouts).toHaveLength(1);
    expect(checkouts[0]?.with?.ref).toBe(expression("github.sha"));
    expect(checkouts[0]?.with?.["persist-credentials"]).toBe(false);
  });

  it("never puts an expression in a shell script: inputs reach `run` only through env", () => {
    for (const step of steps) {
      if (step.run !== undefined) expect(step.run, step.name).not.toContain("${{");
    }
  });

  it("reads the inputs only in the check step, which comes before any install or tool", () => {
    expect(checkIndex).toBeGreaterThan(0);
    const before = steps.slice(0, checkIndex);
    expect(before.map((s) => s.uses?.split("@")[0])).toEqual(["actions/checkout"]);
    steps.forEach((step, index) => {
      if (index === checkIndex) return;
      expect(JSON.stringify(step), step.name ?? step.uses).not.toMatch(/inputs\./);
    });
    const plan = steps.find((s) => s.id === "plan") as Step;
    expect(plan.env?.HEAD_SHA).toBe(expression("steps.commits.outputs.head"));
    expect(plan.env?.BASE).toBe(expression("steps.commits.outputs.base"));
  });

  it("keeps the OIDC permission, with the job tied to main", () => {
    expect(workflow.permissions["id-token"]).toBe("write");
    expect(workflow.permissions.contents).toBe("read");
  });
});

describe("deploy workflow: the check step", () => {
  const temps: string[] = [];
  afterAll(() => {
    for (const dir of temps) rmSync(dir, { recursive: true, force: true });
  });

  /** A repository whose origin/main has two commits, with a third commit off main. */
  function repository() {
    const dir = mkdtempSync(path.join(tmpdir(), "deploy-workflow-"));
    temps.push(dir);
    const git = (...args: string[]) => {
      const result = spawnSync("git", args, {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@example.com",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@example.com",
        },
      });
      if (result.status !== 0) throw new Error(result.stderr);
      return result.stdout.trim();
    };
    git("init", "--quiet", "--initial-branch=main");
    git("commit", "--quiet", "--allow-empty", "-m", "one");
    const first = git("rev-parse", "HEAD");
    git("commit", "--quiet", "--allow-empty", "-m", "two");
    const main = git("rev-parse", "HEAD");
    git("update-ref", "refs/remotes/origin/main", main);
    git("checkout", "--quiet", "-b", "feature");
    git("commit", "--quiet", "--allow-empty", "-m", "unreviewed");
    const feature = git("rev-parse", "HEAD");
    git("checkout", "--quiet", "main");
    return { dir, first, main, feature };
  }

  function runCheck(dir: string, env: Record<string, string>) {
    const output = path.join(dir, "github-output");
    writeFileSync(output, "");
    const result = spawnSync("bash", ["-e", "-c", check.run as string], {
      cwd: dir,
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", HOME: dir, GITHUB_OUTPUT: output, ...env },
    });
    return { status: result.status, stdout: result.stdout, out: readFileSync(output, "utf8") };
  }

  it("on a push, deploys the workflow's own commit", () => {
    const r = repository();
    const result = runCheck(r.dir, {
      EVENT_NAME: "push",
      WORKFLOW_SHA: r.main,
      INPUT_SHA: "",
      INPUT_BASE: "",
    });
    expect(result.status).toBe(0);
    expect(result.out).toBe(`head=${r.main}\nbase=\n`);
  });

  it("on a manual run, accepts an earlier commit of main and a base on main", () => {
    const r = repository();
    const result = runCheck(r.dir, {
      EVENT_NAME: "workflow_dispatch",
      WORKFLOW_SHA: r.main,
      INPUT_SHA: r.first,
      INPUT_BASE: r.first,
    });
    expect(result.status).toBe(0);
    expect(result.out).toBe(`head=${r.first}\nbase=${r.first}\n`);
  });

  it("refuses a commit that is not on main", () => {
    const r = repository();
    const result = runCheck(r.dir, {
      EVENT_NAME: "workflow_dispatch",
      WORKFLOW_SHA: r.main,
      INPUT_SHA: r.feature,
      INPUT_BASE: "",
    });
    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain("is not a commit on main");
    expect(result.out).toBe("");
  });

  it("refuses inputs that are not full SHAs, such as branch names or shell text", () => {
    const r = repository();
    for (const value of ["main", "HEAD~1", r.main.slice(0, 7), `${r.main}; echo hi`, "$(id)"]) {
      for (const input of ["INPUT_SHA", "INPUT_BASE"]) {
        const result = runCheck(r.dir, {
          EVENT_NAME: "workflow_dispatch",
          WORKFLOW_SHA: r.main,
          INPUT_SHA: "",
          INPUT_BASE: "",
          [input]: value,
        });
        expect(result.status, `${input}=${value}`).not.toBe(0);
        expect(result.stdout).toContain("must be");
        expect(result.out).toBe("");
      }
    }
  });

  it("refuses a base that is not on main", () => {
    const r = repository();
    const result = runCheck(r.dir, {
      EVENT_NAME: "workflow_dispatch",
      WORKFLOW_SHA: r.main,
      INPUT_SHA: "",
      INPUT_BASE: r.feature,
    });
    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain("is not a commit on main");
  });
});
