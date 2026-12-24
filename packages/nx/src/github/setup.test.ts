import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MAIN_RULESET_JSON } from "@launchway/config";
import { afterEach, describe, expect, it } from "vitest";
import { ENVIRONMENTS_FILE } from "./config-file.ts";
import {
  IDS_COMMIT_MESSAGE,
  parseSetupArgs,
  type Run,
  type RunResult,
  remoteRepository,
  type SetupOptions,
  setupGitHub,
  shownRemote,
} from "./setup.ts";
import type { SetupUi } from "./ui.ts";

const NAME = "acme/acme-platform";
const IDS = { owner: 1111, repo: 2222 };

/** What a fake GitHub and this folder's git hold; the fake runner changes it as gh and git would. */
interface World {
  gh: boolean;
  signedIn: boolean;
  exists: boolean;
  empty: boolean;
  permission: string;
  immutable: boolean;
  /** "free": GitHub refuses rulesets on this private repository. */
  plan: "free" | "pro";
  /** `org`: an organization's ruleset, which the list shows unless includes_parents=false. */
  rulesets: { id: number; name: string; body: Record<string, unknown>; org?: boolean }[];
  origin?: string;
  /** origin's push URLs, when they differ from its URL. */
  pushUrls?: string[];
  /** How many commits this folder's main has. */
  count: number;
  /** The commits of local main that GitHub's main doesn't have (git log --oneline). */
  ahead: string[];
  branch: string;
  head?: string;
  /** The SHA of main on GitHub, when it has commits. */
  remoteMain?: string;
  dirtyConfig: boolean;
  commits: string[];
  pushes: number;
}

function world(overrides: Partial<World> = {}): World {
  const state: World = {
    gh: true,
    signedIn: true,
    exists: false,
    empty: true,
    permission: "ADMIN",
    immutable: false,
    plan: "pro",
    rulesets: [],
    branch: "main",
    head: "abc123",
    dirtyConfig: false,
    commits: [],
    pushes: 0,
    count: 3,
    ahead: [],
    ...overrides,
  };
  // A repository with commits holds this folder's main, unless the test says otherwise.
  if (state.exists && !state.empty && !("remoteMain" in overrides)) state.remoteMain = state.head;
  return state;
}

const ok = (stdout = ""): RunResult => ({ status: 0, stdout, stderr: "" });
const fail = (stderr: string, status = 1): RunResult => ({ status, stdout: "", stderr });

/** The commands that change something on GitHub or in git. */
const WRITES =
  /^(gh repo create|gh api --method|git remote add|git push|git commit|git add|pnpm exec biome)/;

function fakeRun(state: World, calls: string[]): Run {
  return async (command, args, options = {}) => {
    const line = [command, ...args].join(" ");
    calls.push(line);
    if (command === "gh" && !state.gh) return fail(`spawn gh ENOENT`, 127);
    switch (true) {
      case line === "gh --version":
        return ok("gh version 2.80.0\n");
      case line === "gh auth status --hostname github.com":
        return state.signedIn
          ? ok("Logged in to github.com\n  Token: gho_****")
          : fail("not logged in");
      case line === "git branch --show-current":
        return ok(`${state.branch}\n`);
      case line === "git rev-parse --verify --quiet HEAD":
        return state.head === undefined ? fail("") : ok(`${state.head}\n`);
      case line === "git remote get-url origin":
        return state.origin === undefined
          ? fail("error: No such remote 'origin'", 2)
          : ok(`${state.origin}\n`);
      case line === "git remote get-url --push --all origin":
        return state.origin === undefined
          ? fail("error: No such remote 'origin'", 2)
          : ok(`${(state.pushUrls ?? [state.origin]).join("\n")}\n`);
      case line === "git rev-list --count HEAD":
        return ok(`${state.count}\n`);
      case line === `git log --oneline ${state.remoteMain}..main`:
        return ok(state.ahead.map((commit) => `${commit}\n`).join(""));
      case line.startsWith(`gh repo view ${NAME} --json`):
        return state.exists
          ? ok(
              JSON.stringify({
                isEmpty: state.empty,
                viewerPermission: state.permission,
                url: `https://github.com/${NAME}`,
                sshUrl: `git@github.com:${NAME}.git`,
              }),
            )
          : fail(
              `GraphQL: Could not resolve to a Repository with the name '${NAME}'. (repository)`,
            );
      case line === "gh config get git_protocol":
        return ok("https\n");
      case line === `gh api repos/${NAME}/git/ref/heads/main --jq .object.sha`:
        return state.remoteMain === undefined
          ? fail("gh: Not Found (HTTP 404)")
          : ok(`${state.remoteMain}\n`);
      case line === `gh repo create ${NAME} --private --source . --push`:
        state.exists = true;
        state.empty = false;
        state.origin = `https://github.com/${NAME}.git`;
        state.remoteMain = state.head;
        state.pushes++;
        return ok();
      case line.startsWith("git remote add origin "):
        state.origin = args[3];
        return ok();
      case line === "git push --set-upstream origin main" || line === "git push origin main":
        state.empty = false;
        state.remoteMain = state.head;
        state.pushes++;
        return ok();
      case line === `gh api repos/${NAME}/actions/oidc/customization/sub`:
        return ok(
          JSON.stringify(
            state.immutable
              ? {
                  use_default: true,
                  use_immutable_subject: true,
                  sub_claim_prefix: `repo:acme@${IDS.owner}/acme-platform@${IDS.repo}`,
                }
              : { use_default: true },
          ),
        );
      case line === `gh api repos/${NAME} --jq {owner: .owner.id, repo: .id}`:
        return ok(JSON.stringify(IDS));
      case line.startsWith(`gh api --paginate repos/${NAME}/rulesets?`): {
        if (state.plan === "free")
          return fail(
            "gh: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)",
          );
        // gh runs the --jq filter on every page and prints its results, one per line.
        expect(args).toEqual([
          "api",
          "--paginate",
          `repos/${NAME}/rulesets?includes_parents=false&per_page=100`,
          "--jq",
          '.[] | select(.name == "main") | .id',
        ]);
        const own = state.rulesets.filter((ruleset) => !ruleset.org && ruleset.name === "main");
        return ok(own.map(({ id }) => `${id}\n`).join(""));
      }
      case line.startsWith(`gh api repos/${NAME}/rulesets/`): {
        const id = Number(line.split("/").at(-1));
        const found = state.rulesets.find((ruleset) => ruleset.id === id);
        return found === undefined
          ? fail("Not Found (HTTP 404)")
          : ok(JSON.stringify({ id, source: NAME, ...found.body }));
      }
      case line === `gh api --method POST repos/${NAME}/rulesets --input -`:
        if (state.plan === "free")
          return fail(
            "gh: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)",
          );
        state.rulesets.push({ id: 42, name: "main", body: JSON.parse(options.input ?? "") });
        return ok("{}");
      case line.startsWith(`gh api --method PUT repos/${NAME}/rulesets/`): {
        const found = state.rulesets[0];
        if (found !== undefined) found.body = JSON.parse(options.input ?? "");
        return ok("{}");
      }
      case line === `git status --porcelain -- ${ENVIRONMENTS_FILE}`:
        return ok(state.dirtyConfig ? ` M ${ENVIRONMENTS_FILE}\n` : "");
      case line.startsWith("pnpm exec biome check --write"):
        return ok();
      case line === `git add -- ${ENVIRONMENTS_FILE}`:
        return ok();
      case line === `git commit -m ${IDS_COMMIT_MESSAGE} -- ${ENVIRONMENTS_FILE}`:
        state.commits.push(IDS_COMMIT_MESSAGE);
        state.head = `commit-${state.commits.length}`;
        state.count++;
        return ok();
      default:
        throw new Error(`unexpected command: ${line}`);
    }
  };
}

/** Records what is shown, flattened to one string per message; answers questions from `answers`. */
function recordingUi(answers: boolean[] = []) {
  const shown: string[] = [];
  const errors: string[] = [];
  const questions: string[] = [];
  const ui: SetupUi = {
    intro: (title) => shown.push(title),
    outro: (message) => shown.push(`END ${message}`),
    step: (title) => shown.push(`STEP ${title}`),
    info: (message) => shown.push(message),
    success: (message) => shown.push(`OK ${message}`),
    warn: (message) => shown.push(`WARN ${message}`),
    error: (message) => errors.push(message),
    block: (lines, title) => shown.push(`${title}\n${lines.join("\n")}`),
    async confirm(question) {
      questions.push(question);
      const answer = answers.shift();
      if (answer === undefined) throw new Error(`unexpected question: ${question}`);
      return answer;
    },
  };
  return { ui, shown, errors, questions, text: () => [...shown, ...errors].join("\n") };
}

const ENVIRONMENTS = `export const devops: DevopsAccount = {
  account: "111111111111",
  // The GitHub owner (organization or user) and repository of this code.
  // If GitHub signs this repository's OIDC tokens with its immutable subject, add
  // \`ids: { owner: <owner id>, repo: <repo id> }\` (see \`GitHubRepository\` in @launchway/config).
  github: { owner: "acme", repo: "acme-platform" },
};
`;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function repoRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "github-setup-"));
  roots.push(root);
  mkdirSync(path.join(root, "platform", "config"), { recursive: true });
  writeFileSync(path.join(root, ENVIRONMENTS_FILE), ENVIRONMENTS);
  return root;
}

async function setup(
  state: World,
  options: Partial<SetupOptions> & {
    answers?: boolean[];
    interactive?: boolean;
    ids?: typeof IDS;
    /** What loading the config again gives; by default, the IDs the file now has. */
    readIds?: () => Promise<typeof IDS | undefined>;
  } = {},
) {
  const root = repoRoot();
  const calls: string[] = [];
  const recorded = recordingUi(options.answers);
  const code = await setupGitHub(
    { dryRun: options.dryRun ?? false, yes: options.yes ?? false },
    {
      root,
      github: {
        owner: "acme",
        repo: "acme-platform",
        ...(options.ids ? { ids: options.ids } : {}),
      },
      run: fakeRun(state, calls),
      ui: recorded.ui,
      interactive: options.interactive ?? true,
      readIds:
        options.readIds ??
        (async () => {
          const found = /ids: \{ owner: (\d+), repo: (\d+) \}/.exec(
            readFileSync(path.join(root, ENVIRONMENTS_FILE), "utf8"),
          );
          return found === null ? undefined : { owner: Number(found[1]), repo: Number(found[2]) };
        }),
    },
  );
  const environments = readFileSync(path.join(root, ENVIRONMENTS_FILE), "utf8");
  return {
    code,
    calls,
    writes: calls.filter((call) => WRITES.test(call)),
    environments,
    ...recorded,
  };
}

describe("parseSetupArgs", () => {
  it("takes setup, --dry-run and --yes, and help anywhere", () => {
    expect(parseSetupArgs(["setup"])).toEqual({ dryRun: false, yes: false });
    expect(parseSetupArgs(["setup", "--dry-run", "--yes"])).toEqual({ dryRun: true, yes: true });
    expect(parseSetupArgs(["setup", "--bogus", "-h"])).toBe("help");
    expect(() => parseSetupArgs(["setup", "--force"])).toThrow("unknown option --force");
    expect(() => parseSetupArgs([])).toThrow("launchway github setup");
  });
});

describe("remoteRepository", () => {
  it.each([
    "https://github.com/Acme/acme-platform.git",
    "https://github.com/acme/acme-platform",
    "https://github.com/acme/acme-platform/",
    "https://user:secret@github.com/acme/acme-platform.git",
    "https://github.com:443/acme/acme-platform.git",
    "ssh://git@github.com/acme/acme-platform",
    "ssh://git@github.com:22/acme/acme-platform.git",
    "git@github.com:acme/acme-platform.git",
    "github.com:acme/acme-platform",
  ])("reads acme/acme-platform from %s", (url) => {
    expect(remoteRepository(url)).toBe(NAME);
  });

  it.each([
    "https://evilgithub.com/acme/acme-platform.git",
    "https://github.com.evil.example/acme/acme-platform.git",
    "https://example.com/github.com/acme/acme-platform.git",
    "https://example.com/x?github.com/acme/acme-platform",
    "https://github.com@evil.example/acme/acme-platform.git",
    "git@evilgithub.com:acme/acme-platform.git",
    "git@example.com:github.com:acme/acme-platform.git",
    "git@github.com.evil.example:acme/acme-platform.git",
    "https://gitlab.com/acme/acme-platform.git",
    "https://github.com/acme/acme-platform/tree/main",
    "https://github.com/acme/acme-platform?x=1",
    "file:///github.com/acme/acme-platform",
    "/srv/git/github.com:acme/acme-platform",
  ])("refuses %s", (url) => {
    expect(remoteRepository(url)).toBeUndefined();
  });
});

describe("shownRemote", () => {
  it("shows owner/repo on github.com, never the credentials a URL carries", () => {
    expect(shownRemote("https://user:ghp_secret123@github.com/acme/acme-platform.git")).toBe(
      "github.com/acme/acme-platform",
    );
    expect(shownRemote("https://user:ghp_secret123@gitlab.example/acme/x.git")).toBe(
      "a repository on gitlab.example",
    );
    expect(shownRemote("deploy@git.example.net:acme/x.git")).toBe(
      "a repository on git.example.net",
    );
    expect(shownRemote("../somewhere")).toBe("an address that isn't on github.com");
  });
});

describe("pnpm github:setup", () => {
  it("refuses with exit code 2 without a terminal, --yes or --dry-run, before calling gh", async () => {
    const s = await setup(world(), { interactive: false });
    expect(s.code).toBe(2);
    expect(s.calls).toEqual([]);
    expect(s.errors.join("\n")).toContain(
      "Pass --yes to run every step without asking, or --dry-run",
    );
  });

  it("says how to install gh when it is missing", async () => {
    const s = await setup(world({ gh: false }), { yes: true });
    expect(s.code).toBe(1);
    expect(s.errors.join("\n")).toContain("Install it from https://cli.github.com");
    expect(s.calls).toEqual(["gh --version"]);
  });

  it("says to run gh auth login when gh isn't signed in, and never shows gh auth status", async () => {
    const s = await setup(world({ signedIn: false }), { yes: true });
    expect(s.code).toBe(1);
    expect(s.errors.join("\n")).toContain("Run gh auth login --hostname github.com");
    expect(s.text()).not.toContain("Token");
    // Signed in to github.com is what counts, not to another host gh knows.
    expect(s.calls).toContain("gh auth status --hostname github.com");
  });

  it("creates a new repository, protects main, and asks before each step", async () => {
    const state = world();
    const s = await setup(state, { answers: [true, true] });
    expect(s.code).toBe(0);
    expect(s.questions).toEqual([
      `${NAME} doesn't exist on GitHub yet. This pushes main's 3 commits (git log --oneline main). Create it (private) and push main?`,
      `Create the ruleset main on ${NAME}?`,
    ]);
    expect(s.writes).toEqual([
      `gh repo create ${NAME} --private --source . --push`,
      `gh api --method POST repos/${NAME}/rulesets --input -`,
    ]);
    expect(state.rulesets[0]?.body).toEqual(JSON.parse(MAIN_RULESET_JSON));
    expect(s.text()).toContain(`Nothing to do: ${NAME}'s tokens name it by owner and name`);
    expect(s.text()).toContain(`END ${NAME} is set up on GitHub.`);
    // Each step explains itself before it acts.
    for (const step of ["STEP 1. ", "STEP 2. ", "STEP 3. "]) expect(s.text()).toContain(step);
  });

  it("does nothing the second time: every step is already done", async () => {
    const state = world();
    await setup(state, { yes: true });
    const again = await setup(state, { yes: true });
    expect(again.code).toBe(0);
    expect(again.writes).toEqual([]);
    expect(again.text()).toContain(
      `OK Already done: ${NAME} is on GitHub, and origin points to it.`,
    );
    expect(again.text()).toContain(
      "OK Already done: the ruleset main is there, as Launchway sets it.",
    );
  });

  it("pushes to a repository that exists but is empty, adding origin", async () => {
    const state = world({ exists: true, empty: true });
    const s = await setup(state, { yes: true });
    expect(s.code).toBe(0);
    expect(s.writes.slice(0, 2)).toEqual([
      `git remote add origin https://github.com/${NAME}.git`,
      "git push --set-upstream origin main",
    ]);
  });

  it("only adds origin when GitHub already holds this folder's main", async () => {
    const state = world({ exists: true, empty: false, remoteMain: "abc123" });
    const s = await setup(state, { yes: true });
    expect(s.writes[0]).toBe(`git remote add origin https://github.com/${NAME}.git`);
    expect(s.writes).not.toContain("git push --set-upstream origin main");
  });

  it("writes the IDs without committing when origin isn't set up (step 1 declined)", async () => {
    const state = world({ exists: true, empty: false, remoteMain: "abc123", immutable: true });
    const s = await setup(state, { answers: [false, true] });
    expect(s.questions[1]).toContain(
      "without committing (origin doesn't point to the repository yet)",
    );
    expect(s.writes).toEqual([
      `pnpm exec biome check --write --linter-enabled=false ${ENVIRONMENTS_FILE}`,
    ]);
    expect(s.environments).toContain("ids: { owner: 1111, repo: 2222 }");
    // main stays unprotected until the IDs are on it, and that is not a success.
    expect(s.code).toBe(1);
    expect(s.text()).toContain(
      "WARN main is not protected: the IDs from step 2 must reach main first",
    );
    expect(s.text()).toContain("then run pnpm github:setup again");
    expect(s.text()).toContain("main is not protected yet.");
    expect(s.text()).not.toContain("is set up on GitHub");
    expect(state.rulesets).toEqual([]);
  });

  it("doesn't protect main when the IDs were declined", async () => {
    const state = world({ immutable: true });
    const s = await setup(state, { answers: [true, false] });
    expect(s.questions).toHaveLength(2);
    expect(state.rulesets).toEqual([]);
    expect(s.code).toBe(0);
    expect(s.text()).toContain("END Finished; skipped steps 2 and 3. main is not protected yet.");
  });

  it("fails with --yes on a branch other than main when the IDs are needed", async () => {
    const state = world({
      immutable: true,
      exists: true,
      empty: false,
      origin: `https://github.com/${NAME}.git`,
      branch: "add-thing",
    });
    const s = await setup(state, { yes: true });
    expect(s.code).toBe(1);
    expect(state.rulesets).toEqual([]);
    expect(s.writes).not.toContain("git push origin main");
    expect(s.text()).toContain("WARN main is not protected");
    expect(s.text()).toContain("git switch main");
    expect(s.text()).not.toContain("is set up on GitHub");
  });

  it("says main isn't protected when a person skips step 3", async () => {
    const s = await setup(world(), { answers: [true, false] });
    expect(s.code).toBe(0);
    expect(s.text()).toContain("END Finished; skipped step 3. main is not protected yet.");
  });

  it("pushes nothing over a repository with other commits, and stops", async () => {
    const state = world({ exists: true, empty: false, remoteMain: "other" });
    const s = await setup(state, { yes: true });
    expect(s.code).toBe(1);
    expect(s.writes).toEqual([]);
    expect(s.errors.join("\n")).toContain("never force-pushes");
  });

  it("stops when origin points to another repository", async () => {
    const s = await setup(world({ origin: "git@github.com:someone/else.git" }), { yes: true });
    expect(s.code).toBe(1);
    expect(s.errors.join("\n")).toContain("points to github.com/someone/else, not to");
    expect(s.writes).toEqual([]);
  });

  it("stops when origin fetches from the repository but pushes elsewhere", async () => {
    const state = world({
      exists: true,
      empty: false,
      immutable: true,
      origin: `https://github.com/${NAME}.git`,
      pushUrls: [
        `https://github.com/${NAME}.git`,
        "https://me:ghp_secret123@github.com/someone/else.git",
      ],
    });
    const s = await setup(state, { yes: true });
    expect(s.code).toBe(1);
    expect(s.writes).toEqual([]);
    expect(s.environments).toBe(ENVIRONMENTS);
    expect(s.errors.join("\n")).toContain(
      `fetches from ${NAME} but pushes to github.com/someone/else`,
    );
    expect(s.text()).not.toContain("ghp_secret123");
  });

  it("never shows the credentials in an origin URL", async () => {
    const s = await setup(world({ origin: "https://me:ghp_secret123@github.example/acme/x.git" }), {
      yes: true,
    });
    expect(s.code).toBe(1);
    expect(s.text()).toContain("points to a repository on github.example, not to");
    expect(s.text()).not.toContain("ghp_secret123");
    expect(s.text()).not.toContain("me:");
  });

  it("takes an origin with credentials in it for the repository, without showing them", async () => {
    const state = world({
      exists: true,
      empty: false,
      origin: "https://me:ghp_secret123@github.com/acme/acme-platform.git",
    });
    const s = await setup(state, { yes: true });
    expect(s.code).toBe(0);
    expect(s.text()).not.toContain("ghp_secret123");
  });

  it("needs a first commit on main before it can push", async () => {
    const s = await setup(world({ head: undefined }), { yes: true });
    expect(s.code).toBe(1);
    expect(s.errors.join("\n")).toContain("There is no commit to push yet");
  });

  it("says a read-only account can't push", async () => {
    const s = await setup(world({ exists: true, empty: true, permission: "READ" }), { yes: true });
    expect(s.code).toBe(1);
    expect(s.errors.join("\n")).toContain("can't push to acme/acme-platform (permission: READ)");
  });

  it("writes, formats, commits and pushes the IDs when tokens use the immutable subject", async () => {
    const state = world({ immutable: true });
    const s = await setup(state, { yes: true });
    expect(s.code).toBe(0);
    expect(s.writes).toEqual([
      `gh repo create ${NAME} --private --source . --push`,
      `pnpm exec biome check --write --linter-enabled=false ${ENVIRONMENTS_FILE}`,
      `git add -- ${ENVIRONMENTS_FILE}`,
      `git commit -m ${IDS_COMMIT_MESSAGE} -- ${ENVIRONMENTS_FILE}`,
      "git push origin main",
      // Only after the push: main is protected last.
      `gh api --method POST repos/${NAME}/rulesets --input -`,
    ]);
    expect(s.environments).toContain(
      `  // This repository's OIDC tokens use GitHub's immutable subject, with these IDs.\n  github: { owner: "acme", repo: "acme-platform", ids: { owner: 1111, repo: 2222 } },\n`,
    );
    expect(s.environments).not.toContain("If GitHub signs");
  });

  it("pushes the IDs only when local main is GitHub's main: lists the extra commits and stops", async () => {
    const state = world({
      immutable: true,
      exists: true,
      empty: false,
      origin: `https://github.com/${NAME}.git`,
      remoteMain: "abc000",
      ahead: ["abc123 Add a thing", "abc122 Try something"],
    });
    const s = await setup(state, { yes: true });
    expect(s.code).toBe(1);
    expect(s.writes).toEqual([]);
    expect(state.commits).toEqual([]);
    expect(s.environments).toBe(ENVIRONMENTS);
    expect(s.text()).toContain("This folder's main has 2 commits that GitHub's main doesn't");
    expect(s.text()).toContain(
      "git log --oneline abc000..main\nabc123 Add a thing\nabc122 Try something",
    );
    expect(s.text()).toContain("git reset --keep abc000");
    // And main stays unprotected, so the IDs can still reach it.
    expect(state.rulesets).toEqual([]);
    expect(s.text()).not.toContain("is set up on GitHub");
  });

  it("stops before writing the IDs when GitHub's main has commits this folder lacks", async () => {
    const state = world({
      immutable: true,
      exists: true,
      empty: false,
      origin: `https://github.com/${NAME}.git`,
      remoteMain: "fff999",
    });
    const s = await setup(state, { yes: true });
    expect(s.code).toBe(1);
    expect(s.writes).toEqual([]);
    expect(s.errors.join("\n")).toContain("git pull --ff-only origin main");
  });

  it("puts environments.ts back and commits nothing when the config doesn't load the IDs", async () => {
    for (const readIds of [
      async () => ({ owner: 1111, repo: 9999 }),
      async () => undefined,
      async () => {
        throw new Error("SyntaxError: Unexpected token");
      },
    ]) {
      const state = world({
        immutable: true,
        exists: true,
        empty: false,
        origin: `https://github.com/${NAME}.git`,
      });
      const s = await setup(state, { yes: true, readIds });
      expect(s.code).toBe(1);
      expect(s.environments).toBe(ENVIRONMENTS);
      expect(s.writes).toEqual([
        `pnpm exec biome check --write --linter-enabled=false ${ENVIRONMENTS_FILE}`,
      ]);
      expect(state.commits).toEqual([]);
      expect(state.rulesets).toEqual([]);
      const errors = s.errors.join("\n");
      expect(errors).toContain("was put back as it was and nothing was committed");
      expect(errors).toContain("ids: { owner: 1111, repo: 2222 }");
    }
  });

  it("compares and updates only the repository's own ruleset main, not an organization's", async () => {
    const state = world({
      exists: true,
      empty: false,
      origin: `https://github.com/${NAME}.git`,
      rulesets: [
        { id: 3, name: "main", body: { enforcement: "evaluate" }, org: true },
        { id: 5, name: "releases", body: {} },
      ],
    });
    const s = await setup(state, { yes: true });
    expect(s.code).toBe(0);
    expect(s.calls).toContain(
      `gh api --paginate repos/${NAME}/rulesets?includes_parents=false&per_page=100 --jq .[] | select(.name == "main") | .id`,
    );
    expect(s.writes).toEqual([`gh api --method POST repos/${NAME}/rulesets --input -`]);
    expect(state.rulesets.find((ruleset) => ruleset.org)?.body).toEqual({
      enforcement: "evaluate",
    });
  });

  it("says the IDs are there when the config already has them", async () => {
    const state = world({
      immutable: true,
      exists: true,
      empty: false,
      origin: `https://github.com/${NAME}.git`,
    });
    const s = await setup(state, { yes: true, ids: IDS });
    expect(s.text()).toContain(
      "OK Already done: platform/config/environments.ts has acme/acme-platform's IDs",
    );
    expect(s.writes).toEqual([`gh api --method POST repos/${NAME}/rulesets --input -`]);
  });

  it("writes the IDs without committing when main is already protected", async () => {
    const state = world({
      immutable: true,
      exists: true,
      empty: false,
      origin: `https://github.com/${NAME}.git`,
      rulesets: [{ id: 7, name: "main", body: JSON.parse(MAIN_RULESET_JSON) }],
    });
    const s = await setup(state, { yes: true });
    expect(s.code).toBe(0);
    expect(s.writes).toEqual([
      `pnpm exec biome check --write --linter-enabled=false ${ENVIRONMENTS_FILE}`,
    ]);
    expect(s.environments).toContain("ids: { owner: 1111, repo: 2222 }");
    expect(s.text()).toContain("main is protected, so commit it on a branch");
  });

  it("leaves environments.ts alone when it has uncommitted changes", async () => {
    const state = world({ immutable: true, dirtyConfig: true });
    const s = await setup(state, { yes: true });
    expect(s.code).toBe(1);
    expect(s.environments).toBe(ENVIRONMENTS);
    expect(s.errors.join("\n")).toContain("has changes that aren't committed");
  });

  it("warns when the config has IDs but the tokens name the repository", async () => {
    const state = world({ exists: true, empty: false, origin: `https://github.com/${NAME}.git` });
    const s = await setup(state, { yes: true, ids: IDS });
    expect(s.code).toBe(1);
    expect(s.text()).toContain("Remove ids from devops.github");
  });

  it("explains the plan error instead of failing with GitHub's message", async () => {
    const state = world({
      exists: true,
      empty: false,
      origin: `https://github.com/${NAME}.git`,
      plan: "free",
    });
    const s = await setup(state, { yes: true });
    expect(s.code).toBe(1);
    const errors = s.errors.join("\n");
    expect(errors).toContain("needs a paid plan (GitHub Pro, Team or Enterprise) for acme");
    expect(errors).toContain("make the repository public");
    expect(errors).not.toContain("HTTP 403");
  });

  it("says protecting main needs admin rights", async () => {
    const state = world({
      exists: true,
      empty: false,
      origin: `https://github.com/${NAME}.git`,
      permission: "WRITE",
    });
    const s = await setup(state, { yes: true });
    expect(s.code).toBe(1);
    expect(s.errors.join("\n")).toContain("needs admin rights on acme/acme-platform");
    expect(s.writes).toEqual([]);
  });

  it("shows how a ruleset main differs, updates it on a yes, and leaves it with --yes", async () => {
    const weaker = JSON.parse(MAIN_RULESET_JSON);
    weaker.rules = weaker.rules.filter(
      (rule: { type: string }) => rule.type !== "non_fast_forward",
    );
    weaker.rules.push({ type: "required_signatures" });
    const existing = () =>
      world({
        exists: true,
        empty: false,
        origin: `https://github.com/${NAME}.git`,
        rulesets: [{ id: 7, name: "main", body: structuredClone(weaker) }],
      });

    const withYes = await setup(existing(), { yes: true });
    expect(withYes.writes).toEqual([]);
    // Not a success: main isn't protected as expected.
    expect(withYes.code).toBe(1);
    expect(withYes.text()).not.toContain("is set up on GitHub");
    expect(withYes.text()).toContain(
      "END Finished, with one step to do by hand: see above. main's ruleset still differs from Launchway's.",
    );
    expect(withYes.text()).toContain("rule non_fast_forward is missing");
    expect(withYes.text()).toContain("rule required_signatures is extra");
    expect(withYes.text()).toContain("Left as it is: --yes never changes a ruleset");

    const state = existing();
    const asked = await setup(state, { answers: [true] });
    expect(asked.questions).toEqual(["Update it to Launchway's ruleset?"]);
    expect(asked.writes).toEqual([`gh api --method PUT repos/${NAME}/rulesets/7 --input -`]);
    expect(state.rulesets[0]?.body).toEqual(JSON.parse(MAIN_RULESET_JSON));
  });

  it("skips a step on a no and says how to come back to it", async () => {
    const state = world();
    const s = await setup(state, { answers: [false] });
    expect(s.code).toBe(0);
    expect(s.writes).toEqual([]);
    expect(s.text()).toContain("Needs acme/acme-platform on GitHub first (step 1)");
    expect(s.text()).toContain("END Finished; skipped step 1.");
  });

  describe("--dry-run", () => {
    it("for a new repository, says what each step would do and changes nothing", async () => {
      const state = world({ immutable: true });
      const s = await setup(state, { dryRun: true, interactive: false });
      expect(s.code).toBe(0);
      expect(s.writes).toEqual([]);
      expect(s.questions).toEqual([]);
      const text = s.text();
      expect(text).toContain(`gh repo create ${NAME} --private --source . --push`);
      expect(text).toContain(
        `Would check whether its tokens use the immutable subject, once ${NAME} exists on GitHub:\ngh api repos/${NAME}/actions/oidc/customization/sub`,
      );
      expect(text).toContain(`gh api --method POST repos/${NAME}/rulesets --input -`);
      expect(text).toContain('"require_code_owner_review": true');
      expect(text).toContain("END Dry run: nothing was changed.");
    });

    it("for an existing repository, reads its settings and says what it would change", async () => {
      const state = world({
        immutable: true,
        exists: true,
        empty: false,
        origin: `https://github.com/${NAME}.git`,
      });
      const s = await setup(state, { dryRun: true, interactive: false });
      expect(s.writes).toEqual([]);
      expect(s.environments).toBe(ENVIRONMENTS);
      expect(s.text()).toContain(
        "owner 1111, repository 2222. Would write them as devops.github.ids in platform/config/environments.ts, format it, commit it",
      );
      expect(s.text()).toContain(
        `${NAME} has no ruleset named main. Would run:\ngh api --method POST repos/${NAME}/rulesets --input -\nwith this body on its standard input:\n{`,
      );
    });

    it("holds back step 3 like the real run, with its exit code, on a branch other than main", async () => {
      const existing = () =>
        world({
          immutable: true,
          exists: true,
          empty: false,
          origin: `https://github.com/${NAME}.git`,
          branch: "add-thing",
        });
      const dry = await setup(existing(), { dryRun: true, interactive: false });
      const real = await setup(existing(), { yes: true });
      expect(dry.code).toBe(1);
      expect(dry.code).toBe(real.code);
      expect(dry.writes).toEqual([]);
      expect(dry.environments).toBe(ENVIRONMENTS);
      expect(dry.text()).toContain("WARN Would wait, leaving main unprotected");
      expect(dry.text()).not.toContain("has no ruleset named main. Would run");
      expect(dry.text()).toContain(
        "END Dry run: nothing was changed. The real run would leave one step to do by hand: see above. main is not protected yet.",
      );
    });
  });
});
