import path from "node:path";
import type { Environment } from "@launchway/config";
import { describe, expect, it } from "vitest";
import type { AccountsConfig } from "./checks.ts";
import {
  DEPLOYMENTS_LOG,
  type Deps,
  type Options,
  parseArgs,
  runBootstrap,
  runDeploy,
} from "./commands.ts";
import {
  type Events,
  EXPIRED,
  FIXTURES,
  fakePrompter,
  fakeRunner,
  identity,
  type Reply,
  tempChoices,
} from "./testing.ts";

const allOff = {
  waf: "off",
  cloudTrail: false,
  guardDuty: false,
  securityHub: false,
  inspector: false,
  orgPolicies: false,
} as const;

const staging: Environment = {
  name: "staging",
  account: "222222222222",
  region: "us-east-1",
  cidr: "10.10.0.0/16",
  nat: "none",
  security: allOff,
};
const prod: Environment = {
  name: "prod",
  account: "333333333333",
  region: "us-east-1",
  cidr: "10.20.0.0/16",
  nat: "single",
  security: { ...allOff, guardDuty: true, waf: "standard" },
};
const config: AccountsConfig = {
  devops: { account: "111111111111", region: "us-east-1", security: allOff },
  environments: [staging, prod],
};

const ACCOUNTS = { devops: "111111111111", staging: "222222222222", prod: "333333333333" };

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const NOW = new Date("2026-12-16T10:00:00.000Z");

const GIT_OK: Record<string, Reply> = {
  "git status --porcelain": { stdout: "" },
  "git rev-parse --abbrev-ref HEAD": { stdout: "main\n" },
  "git rev-parse HEAD": { stdout: `${COMMIT}\n` },
  "git fetch --quiet origin main": {},
  "git rev-list --left-right --count HEAD...origin/main": { stdout: "0\t0\n" },
};

interface Setup {
  account?: string;
  yes?: boolean;
  allowDirty?: boolean;
  confirm?: boolean;
  config?: AccountsConfig;
  /** The account `aws sts get-caller-identity` answers with. */
  signedInTo?: string;
  overrides?: Record<string, Reply>;
  /** The synthesized manifest.json; by default two stacks for the account. */
  manifest?: string | null;
  /** The pipelines app's manifest.json (devops only); by default two devops stacks. */
  pipelinesManifest?: string;
  /** What `aws cloudformation describe-stacks` lists; by default nothing. */
  deployed?: { StackName: string; StackStatus: string; Tags?: { Key: string; Value: string }[] }[];
  /** The example values `findPlaceholders` reports, by account ID; by default none. */
  placeholders?: Record<string, string[]>;
  /** What the person types when asked for the account name. */
  typed?: string;
  /** Makes writing the deployment record fail. */
  appendFails?: boolean;
  command: "bootstrap" | "deploy";
}

/** sso.config has company-staging (222…) and company-prod (333…); devops uses default.config. */
function setup(s: Setup) {
  const events: Events = [];
  const logs: string[] = [];
  const account = s.account ?? "staging";
  const fixture = account === "devops" ? "default.config" : "sso.config";
  const appended: { file: string; text: string }[] = [];
  const checked: string[] = [];
  const runner = fakeRunner(events, (line) => {
    if (s.overrides && line in s.overrides) return s.overrides[line];
    if (line.startsWith("aws cloudformation describe-stacks")) {
      return { stdout: JSON.stringify({ Stacks: s.deployed ?? [] }) };
    }
    if (line.startsWith("aws sts get-caller-identity")) {
      return identity(s.signedInTo ?? ACCOUNTS[account as keyof typeof ACCOUNTS] ?? "000000000000");
    }
    if (line in GIT_OK) return GIT_OK[line];
    return undefined;
  });
  const deps: Deps = {
    runner,
    prompter: fakePrompter(events, {
      confirm: s.confirm ?? true,
      ...(s.typed !== undefined ? { ask: s.typed } : {}),
    }),
    log: (line) => logs.push(line),
    root: "/repo",
    config: s.config ?? config,
    app: {
      cwd: "/repo/platform/accounts",
      app: "node main.ts",
      selectArgs: (name) => ["--context", `account=${name}`],
      outdir: (name) => `cdk.deploy/${name}`,
    },
    pipelinesApp: {
      cwd: "/repo/platform/pipelines",
      app: "node main.ts",
      selectArgs: () => [],
      outdir: (name) => `cdk.deploy/${name}`,
    },
    configPath: path.join(FIXTURES, fixture),
    choicesPath: tempChoices(),
    readFile: (file) => {
      events.push(`read ${file}`);
      if (file.startsWith("/repo/platform/pipelines/")) {
        return (
          s.pipelinesManifest ??
          manifest({
            "pipeline-orders-api-infra": "aws://111111111111/us-east-1",
            "pipeline-platform-pipelines": "aws://111111111111/us-east-1",
          })
        );
      }
      if (s.manifest === null) throw new Error(`ENOENT: ${file}`);
      if (s.manifest !== undefined) return s.manifest;
      const env = `aws://${ACCOUNTS[account as keyof typeof ACCOUNTS]}/us-east-1`;
      return manifest({
        [`platform-baseline-${account}`]: env,
        [`platform-network-${account}`]: env,
      });
    },
    appendFile: (file, text) => {
      if (s.appendFails) throw new Error("EACCES: permission denied");
      appended.push({ file, text });
    },
    now: () => NOW,
    findPlaceholders: (entry) => {
      checked.push(entry.account);
      return s.placeholders?.[entry.account] ?? [];
    },
  };
  const options: Options = {
    command: s.command,
    account,
    yes: s.yes ?? false,
    allowDirty: s.allowDirty ?? false,
  };
  const run = () =>
    s.command === "bootstrap" ? runBootstrap(options, deps) : runDeploy(options, deps);
  return { events, logs, runner, run, appended, checked };
}

/**
 * A manifest.json; a stack `platform-<part>-<account>` is named `platform-<part>` in
 * CloudFormation, and any other stack (the pipelines app's) by its ID.
 */
function manifest(stacks: Record<string, string>): string {
  const artifacts: Record<string, unknown> = { Tree: { type: "cdk:tree" } };
  for (const [id, environment] of Object.entries(stacks)) {
    const stackName = id.startsWith("platform-") ? id.replace(/-[a-z0-9]+$/, "") : id;
    artifacts[id] = { type: "aws:cloudformation:stack", environment, properties: { stackName } };
    artifacts[`${id}.assets`] = { type: "cdk:asset-manifest", environment };
  }
  return JSON.stringify({ version: "48.0.0", artifacts });
}

const STS = (profile: string) => `aws sts get-caller-identity --profile ${profile} --output json`;
const LIST = (profile: string) =>
  `aws cloudformation describe-stacks --profile ${profile} --region us-east-1 --output json`;
const GIT_CHECKS = Object.keys(GIT_OK);

describe("parseArgs", () => {
  it("reads the command, the account and the flags", () => {
    expect(parseArgs(["deploy", "staging", "--yes", "--allow-dirty", "--profile", "p"])).toEqual({
      command: "deploy",
      account: "staging",
      yes: true,
      allowDirty: true,
      profile: "p",
    });
    expect(parseArgs(["bootstrap", "--profile=q", "prod"])).toEqual({
      command: "bootstrap",
      account: "prod",
      yes: false,
      allowDirty: false,
      profile: "q",
    });
  });

  it("rejects unknown flags and extra arguments with the usage", () => {
    expect(() => parseArgs(["deploy", "staging", "--force"])).toThrow(
      /unexpected argument "--force".*\n.*usage/s,
    );
    expect(() => parseArgs(["deploy", "staging", "prod"])).toThrow(/unexpected argument "prod"/);
    expect(() => parseArgs(["destroy", "staging"])).toThrow(/usage/);
    expect(() => parseArgs(["deploy", "staging", "--profile"])).toThrow(/--profile needs a name/);
  });
});

describe("account:bootstrap", () => {
  it("bootstraps devops without trust, with termination protection", async () => {
    const { events, run } = setup({ command: "bootstrap", account: "devops" });
    expect(await run()).toBe(0);
    expect(events).toEqual([
      STS("default"),
      ...GIT_CHECKS,
      "confirm: Bootstrap devops (111111111111)?",
      "pnpm exec cdk bootstrap aws://111111111111/us-east-1 --profile default --termination-protection",
    ]);
  });

  it("bootstraps staging trusting devops, in the repository root", async () => {
    const { events, runner, run } = setup({ command: "bootstrap", account: "staging" });
    expect(await run()).toBe(0);
    expect(events.at(-1)).toBe(
      "pnpm exec cdk bootstrap aws://222222222222/us-east-1 --profile company-staging --termination-protection " +
        "--trust 111111111111 --trust-for-lookup 111111111111 " +
        "--cloudformation-execution-policies arn:aws:iam::aws:policy/AdministratorAccess",
    );
    expect(runner.calls.at(-1)?.options).toEqual({ cwd: "/repo", capture: false });
  });

  it("prints the plan and the command before asking", async () => {
    const { logs, run } = setup({ command: "bootstrap", account: "staging" });
    await run();
    const text = logs.join("\n");
    expect(text).toContain(
      "Lets the devops account 111111111111 deploy here and look up values here.",
    );
    expect(text).toContain("Command: pnpm exec cdk bootstrap aws://222222222222/us-east-1");
  });

  it("--yes skips the question", async () => {
    const { events, run } = setup({ command: "bootstrap", yes: true });
    expect(await run()).toBe(0);
    expect(events.some((e) => e.startsWith("confirm:"))).toBe(false);
  });

  it("changes nothing when the person says no", async () => {
    const { events, logs, run } = setup({ command: "bootstrap", confirm: false });
    expect(await run()).toBe(1);
    expect(events.some((e) => e.includes("cdk bootstrap"))).toBe(false);
    expect(logs).toContain("Stopped. Nothing was changed.");
  });

  it("stops when a non-devops account is bootstrapped and devops isn't in the config", async () => {
    const { events, run } = setup({
      command: "bootstrap",
      config: { devops: undefined, environments: [staging, prod] },
    });
    await expect(run()).rejects.toThrow(
      /staging must trust the devops account, but devops is not in/,
    );
    expect(events).toEqual([]);
  });

  it("refuses to bootstrap an environment that would trust an example devops account", async () => {
    const { checked, events, run } = setup({
      command: "bootstrap",
      account: "staging",
      placeholders: {
        "111111111111": ["The devops account: the account ID 111111111111 is a placeholder."],
      },
    });
    await expect(run()).rejects.toThrow(/^devops still has example values/);
    expect(checked).toEqual(["222222222222", "111111111111"]);
    expect(events).toEqual([]);
  });

  it("deploy of an environment does not check the devops entry", async () => {
    const { checked, run } = setup({
      command: "deploy",
      account: "staging",
      placeholders: {
        "111111111111": ["The devops account: the account ID 111111111111 is a placeholder."],
      },
    });
    expect(await run()).toBe(0);
    expect(checked).toEqual(["222222222222"]);
  });

  it("reports a failed cdk bootstrap", async () => {
    const { run } = setup({
      command: "bootstrap",
      overrides: {
        "pnpm exec cdk bootstrap aws://222222222222/us-east-1 --profile company-staging --termination-protection --trust 111111111111 --trust-for-lookup 111111111111 --cloudformation-execution-policies arn:aws:iam::aws:policy/AdministratorAccess":
          { status: 1 },
      },
    });
    await expect(run()).rejects.toThrow(/`cdk bootstrap` failed with exit code 1/);
  });
});

describe("account:deploy", () => {
  it("runs identity check, git check, stack list, synth, diff, confirm and deploy in that order", async () => {
    const { events, runner, run } = setup({ command: "deploy", account: "staging" });
    expect(await run()).toBe(0);
    const stacks = "platform-baseline-staging platform-network-staging";
    expect(events).toEqual([
      STS("company-staging"),
      ...GIT_CHECKS,
      LIST("company-staging"),
      "pnpm exec cdk synth --app node main.ts --context account=staging --output cdk.deploy/staging --profile company-staging --quiet",
      "read /repo/platform/accounts/cdk.deploy/staging/manifest.json",
      `pnpm exec cdk diff --app cdk.deploy/staging --profile company-staging ${stacks}`,
      "confirm: Deploy these changes to staging (222222222222)?",
      `pnpm exec cdk deploy --app cdk.deploy/staging --profile company-staging --require-approval broadening ${stacks}`,
    ]);
    // The app's directory is where the CDK CLI runs; deploy is interactive.
    expect(runner.calls.at(-1)?.options).toEqual({
      cwd: "/repo/platform/accounts",
      capture: false,
    });
  });

  it("shows the stacks and the fixed-cost switches before asking", async () => {
    const { logs, run } = setup({ command: "deploy", account: "prod" });
    await run();
    const text = logs.join("\n");
    expect(text).toContain("  - platform-baseline-prod\n  - platform-network-prod");
    expect(text).toContain("costs are estimates, us-east-1");
    expect(text).toContain(
      "  NAT: single (about $33 + about $3.65 for its public IPv4 address = about $36.65 a month)",
    );
    expect(text).toContain(
      "  Security modules on: WAF (standard), GuardDuty (each has a monthly cost",
    );
    expect(text).toContain(
      "  Security modules off: CloudTrail trail, Security Hub, Inspector, Organization policies",
    );
  });

  it("shows the regional NAT cost with its public IPv4 addresses", async () => {
    const { logs, run } = setup({
      command: "deploy",
      config: { ...config, environments: [{ ...staging, nat: "regional" }, prod] },
    });
    await run();
    expect(logs.join("\n")).toContain(
      "  NAT: regional (about $99 with three zones + about $3.65 per public IPv4 address " +
        "(one per active zone, so about $11) = about $110 a month)",
    );
  });

  it("shows the devops security switches like any environment's", async () => {
    const { logs, run } = setup({
      command: "deploy",
      account: "devops",
      config: {
        ...config,
        devops: {
          account: "111111111111",
          region: "us-east-1",
          security: { ...allOff, cloudTrail: true, guardDuty: true },
        },
      },
    });
    await run();
    const text = logs.join("\n");
    expect(text).toContain("Fixed-cost switches for devops");
    expect(text).toContain("  NAT: none (devops has no VPC)");
    expect(text).toContain(
      "  Security modules on: CloudTrail trail, GuardDuty (each has a monthly cost",
    );
    expect(text).toContain(
      "  Security modules off: WAF, Security Hub, Inspector, Organization policies",
    );
    expect(text).not.toContain("no security switches");
  });

  it("warns about deployed stacks that are no longer synthesized, and deletes nothing", async () => {
    const { events, logs, run } = setup({
      command: "deploy",
      account: "prod",
      deployed: [
        { StackName: "platform-baseline", StackStatus: "UPDATE_COMPLETE" },
        { StackName: "platform-network", StackStatus: "CREATE_COMPLETE" },
        { StackName: "platform-guardduty", StackStatus: "CREATE_COMPLETE" },
        { StackName: "platform-waf", StackStatus: "UPDATE_COMPLETE" },
        // Not account-setup stacks: ignored.
        { StackName: "CDKToolkit", StackStatus: "CREATE_COMPLETE" },
        { StackName: "orders-api", StackStatus: "CREATE_COMPLETE" },
        {
          StackName: "platform-pipelines",
          StackStatus: "CREATE_COMPLETE",
          Tags: [{ Key: "project", Value: "pipelines" }],
        },
        { StackName: "platform-inspector", StackStatus: "DELETE_COMPLETE" },
      ],
    });
    expect(await run()).toBe(0);
    const text = logs.join("\n");
    const plan = text.slice(0, text.indexOf("Deployed prod."));
    expect(plan).toContain("WARNING: 2 stack(s) deployed in prod are no longer in the config.");
    for (const name of ["platform-guardduty", "platform-waf"]) {
      expect(plan).toContain(`  ${name} (`);
      expect(plan).toContain(
        `    aws cloudformation update-termination-protection --no-enable-termination-protection --stack-name ${name} --profile company-prod --region us-east-1`,
      );
      expect(plan).toContain(
        `    aws cloudformation delete-stack --stack-name ${name} --profile company-prod --region us-east-1`,
      );
    }
    expect(plan).toContain(
      "This stack is no longer in the config and keeps running (and costing) until you remove it.",
    );
    expect(plan).toContain("First turn off the projects' WAF switch");
    expect(plan).toContain("Retained resources (the CloudTrail and Config buckets, log groups)");
    expect(plan).toContain('platform/accounts/README.md, "Turning a module off"');
    for (const name of [
      "platform-baseline ",
      "platform-network ",
      "CDKToolkit",
      "orders-api",
      "platform-pipelines",
      "platform-inspector",
    ]) {
      expect(plan).not.toContain(`  ${name}(`);
      expect(plan).not.toContain(`--stack-name ${name.trim()} `);
    }
    // The warning comes before the question, and no command deletes or changes protection.
    expect(events.indexOf("confirm: Deploy these changes to prod (333333333333)?")).toBeGreaterThan(
      events.indexOf(LIST("company-prod")),
    );
    expect(events.filter((e) => e.startsWith("aws "))).toEqual([
      STS("company-prod"),
      LIST("company-prod"),
    ]);
    expect(events.some((e) => /delete|termination-protection|destroy/.test(e))).toBe(false);
    expect(text).toContain(
      "Still deployed but no longer in the config: platform-guardduty, platform-waf.",
    );
  });

  it("prints no warning when the deployed stacks match the synthesis", async () => {
    const { logs, run } = setup({
      command: "deploy",
      deployed: [
        { StackName: "platform-baseline", StackStatus: "UPDATE_COMPLETE" },
        { StackName: "platform-network", StackStatus: "UPDATE_ROLLBACK_COMPLETE" },
        { StackName: "CDKToolkit", StackStatus: "CREATE_COMPLETE" },
      ],
    });
    expect(await run()).toBe(0);
    const text = logs.join("\n");
    expect(text).not.toContain("WARNING");
    expect(text).not.toContain("no longer in the config");
  });

  it("stops before synth when the deployed stacks can't be listed", async () => {
    const { events, run } = setup({
      command: "deploy",
      overrides: {
        [LIST("company-staging")]: { status: 254, stderr: "An error occurred (AccessDenied)\n" },
      },
    });
    await expect(run()).rejects.toThrow(
      /could not list the stacks of staging: An error occurred \(AccessDenied\)\. Nothing was deployed/,
    );
    expect(events.some((e) => e.startsWith("pnpm"))).toBe(false);
  });

  it("records the deployment in the local log", async () => {
    const { appended, logs, run } = setup({ command: "deploy", account: "staging" });
    expect(await run()).toBe(0);
    expect(appended).toEqual([
      {
        file: path.join("/repo", DEPLOYMENTS_LOG),
        text:
          "2026-12-16T10:00:00.000Z\taccount=staging\tid=222222222222\tregion=us-east-1\t" +
          `commit=${COMMIT}\tdirty=no\treviewed=yes\tstacks=platform-baseline,platform-network\n`,
      },
    ]);
    expect(DEPLOYMENTS_LOG).toBe(path.join(".launchway", "deployments.local.log"));
    expect(logs).toContain("Recorded in .launchway/deployments.local.log.");
  });

  it("records a dirty deployment as dirty", async () => {
    const { appended, run } = setup({
      command: "deploy",
      allowDirty: true,
      typed: "staging",
      overrides: { "git status --porcelain": { stdout: " M a.ts\n" } },
    });
    expect(await run()).toBe(0);
    expect(appended[0]?.text).toContain("\tdirty=yes\treviewed=no\t");
  });

  it("records nothing when the deploy fails or is declined", async () => {
    const failed = setup({
      command: "deploy",
      overrides: {
        "pnpm exec cdk deploy --app cdk.deploy/staging --profile company-staging --require-approval broadening platform-baseline-staging platform-network-staging":
          { status: 1 },
      },
    });
    await expect(failed.run()).rejects.toThrow(/`cdk deploy` failed/);
    expect(failed.appended).toEqual([]);
    const declined = setup({ command: "deploy", confirm: false });
    expect(await declined.run()).toBe(1);
    expect(declined.appended).toEqual([]);
  });

  it("still succeeds when the record can't be written, and says so", async () => {
    const { logs, run } = setup({ command: "deploy", appendFails: true });
    expect(await run()).toBe(0);
    expect(logs.join("\n")).toMatch(
      /The deploy succeeded, but it could not be recorded in .*deployments\.local\.log: EACCES/,
    );
  });

  it("--yes skips our question but keeps cdk's approval for broadening changes", async () => {
    const { events, run } = setup({ command: "deploy", yes: true });
    expect(await run()).toBe(0);
    expect(events.some((e) => e.startsWith("confirm:"))).toBe(false);
    expect(events.at(-1)).toContain("--require-approval broadening");
  });

  it("deploys nothing when the person says no", async () => {
    const { events, run } = setup({ command: "deploy", confirm: false });
    expect(await run()).toBe(1);
    expect(events.at(-1)).toBe("confirm: Deploy these changes to staging (222222222222)?");
  });

  it("stops when synth fails", async () => {
    const { events, run } = setup({
      command: "deploy",
      overrides: {
        "pnpm exec cdk synth --app node main.ts --context account=staging --output cdk.deploy/staging --profile company-staging --quiet":
          { status: 1 },
      },
    });
    await expect(run()).rejects.toThrow(/`cdk synth` failed.*Nothing was deployed/);
    expect(events.some((e) => e.includes("cdk diff"))).toBe(false);
  });

  it("stops when the app has no stacks for the account", async () => {
    const { events, run } = setup({ command: "deploy", manifest: manifest({}) });
    await expect(run()).rejects.toThrow(/synthesized no stacks for staging/);
    expect(events.some((e) => e.includes("cdk diff"))).toBe(false);
  });

  it("stops when a synthesized stack is for another account", async () => {
    const { events, run } = setup({
      command: "deploy",
      manifest: manifest({
        "platform-baseline-staging": "aws://222222222222/us-east-1",
        "platform-baseline-prod": "aws://333333333333/us-east-1",
      }),
    });
    await expect(run()).rejects.toThrow(
      /another environment than aws:\/\/222222222222\/us-east-1: platform-baseline-prod \(aws:\/\/333333333333\/us-east-1\)/,
    );
    expect(events.some((e) => e.includes("cdk diff"))).toBe(false);
  });

  it("stops when synth wrote no manifest", async () => {
    const { events, run } = setup({ command: "deploy", manifest: null });
    await expect(run()).rejects.toThrow(
      /`cdk synth` wrote no .*manifest\.json\. Nothing was deployed/,
    );
    expect(events.some((e) => e.includes("cdk diff"))).toBe(false);
  });
});

describe("account:deploy devops: the pipelines app", () => {
  const PIPELINES = "pipeline-orders-api-infra pipeline-platform-pipelines";

  it("deploys the account stacks, then the pipelines app with its own synth, diff and question", async () => {
    const { events, runner, run } = setup({ command: "deploy", account: "devops" });
    expect(await run()).toBe(0);
    const stacks = "platform-baseline-devops platform-network-devops";
    expect(events).toEqual([
      STS("default"),
      ...GIT_CHECKS,
      LIST("default"),
      "pnpm exec cdk synth --app node main.ts --context account=devops --output cdk.deploy/devops --profile default --quiet",
      "read /repo/platform/accounts/cdk.deploy/devops/manifest.json",
      `pnpm exec cdk diff --app cdk.deploy/devops --profile default ${stacks}`,
      "confirm: Deploy these changes to devops (111111111111)?",
      `pnpm exec cdk deploy --app cdk.deploy/devops --profile default --require-approval broadening ${stacks}`,
      LIST("default"),
      "pnpm exec cdk synth --app node main.ts --output cdk.deploy/devops --profile default --quiet",
      "read /repo/platform/pipelines/cdk.deploy/devops/manifest.json",
      `pnpm exec cdk diff --app cdk.deploy/devops --profile default ${PIPELINES}`,
      "confirm: Deploy the pipelines to devops (111111111111)?",
      `pnpm exec cdk deploy --app cdk.deploy/devops --profile default --require-approval broadening ${PIPELINES}`,
    ]);
    // The pipelines app runs from its own folder, by path.
    const pipelineCalls = runner.calls.slice(-3);
    expect(pipelineCalls.map((c) => c.options.cwd)).toEqual([
      "/repo/platform/pipelines",
      "/repo/platform/pipelines",
      "/repo/platform/pipelines",
    ]);
  });

  it("shows the pipeline stacks, the cost and the first automatic runs before asking", async () => {
    const { events, logs, run } = setup({ command: "deploy", account: "devops" });
    await run();
    const text = logs.join("\n");
    expect(text).toContain("  - pipeline-orders-api-infra\n  - pipeline-platform-pipelines");
    expect(text).toContain("no fixed monthly cost");
    expect(text).toContain("CodePipeline starts every pipeline it creates once");
    expect(text).toContain("deploys its unit to staging");
    expect(text).toContain("Update pending connection");
    const asked = events.indexOf("confirm: Deploy the pipelines to devops (111111111111)?");
    const planned = logs.findIndex((line) => line.includes("Deploy the pipelines to devops"));
    expect(asked).toBeGreaterThan(0);
    expect(planned).toBeGreaterThan(0);
  });

  it("records the account stacks and the pipelines separately", async () => {
    const { appended, run } = setup({ command: "deploy", account: "devops" });
    await run();
    expect(appended).toHaveLength(2);
    expect(appended[0]?.text).toContain("stacks=platform-baseline,platform-network");
    expect(appended[1]?.text).toContain("account=devops");
    expect(appended[1]?.text).toContain(
      "stacks=pipeline-orders-api-infra,pipeline-platform-pipelines",
    );
  });

  it("deploys no pipelines when the account deploy is declined", async () => {
    const { events, run } = setup({ command: "deploy", account: "devops", confirm: false });
    expect(await run()).toBe(1);
    expect(
      events.some(
        (e) => e.includes("platform/pipelines") || e.includes("pipeline-orders-api-infra"),
      ),
    ).toBe(false);
  });

  it("deploys no pipelines when the account deploy fails", async () => {
    const { events, run } = setup({
      command: "deploy",
      account: "devops",
      overrides: {
        "pnpm exec cdk deploy --app cdk.deploy/devops --profile default --require-approval broadening platform-baseline-devops platform-network-devops":
          { status: 1 },
      },
    });
    await expect(run()).rejects.toThrow(/`cdk deploy` failed/);
    expect(events.some((e) => e.includes("pipeline-orders-api-infra"))).toBe(false);
  });

  it("stops before the pipelines' diff when a pipeline stack is not for devops", async () => {
    const { events, run } = setup({
      command: "deploy",
      account: "devops",
      pipelinesManifest: manifest({
        "pipeline-platform-pipelines": "aws://111111111111/us-east-1",
        "pipeline-orders-api-infra": "aws://222222222222/us-east-1",
      }),
    });
    await expect(run()).rejects.toThrow(
      /the pipelines app synthesized stacks for another environment than aws:\/\/111111111111\/us-east-1: pipeline-orders-api-infra/,
    );
    expect(
      events.some((e) => e.includes(`diff --app cdk.deploy/devops --profile default ${PIPELINES}`)),
    ).toBe(false);
    expect(events.at(-1)).toBe("read /repo/platform/pipelines/cdk.deploy/devops/manifest.json");
  });

  it("--yes skips both questions but keeps cdk's approval for broadening changes", async () => {
    const { events, run } = setup({ command: "deploy", account: "devops", yes: true });
    expect(await run()).toBe(0);
    expect(events.some((e) => e.startsWith("confirm:"))).toBe(false);
    expect(events.filter((e) => e.includes("--require-approval broadening"))).toHaveLength(2);
  });

  it("warns about pipeline stacks whose unit is gone, and deletes nothing", async () => {
    const { events, logs, run } = setup({
      command: "deploy",
      account: "devops",
      deployed: [
        { StackName: "platform-baseline", StackStatus: "UPDATE_COMPLETE" },
        {
          StackName: "pipeline-orders-api-infra",
          StackStatus: "CREATE_COMPLETE",
          Tags: [{ Key: "project", Value: "pipelines" }],
        },
        {
          StackName: "pipeline-old-infra",
          StackStatus: "CREATE_COMPLETE",
          Tags: [{ Key: "project", Value: "pipelines" }],
        },
      ],
    });
    expect(await run()).toBe(0);
    const text = logs.join("\n");
    expect(text).toContain("1 pipeline stack(s) are deployed but no longer synthesized");
    expect(text).toContain("  - pipeline-old-infra (CREATE_COMPLETE)");
    expect(text).not.toContain("  - pipeline-orders-api-infra (");
    // The account part ignores the pipelines' stacks.
    expect(text).not.toContain("are no longer in the config");
    expect(events.some((e) => /delete|termination-protection|destroy/.test(e))).toBe(false);
  });

  it("explains a leftover pipelines-shared stack (the former shared artifact bucket), and deletes nothing", async () => {
    const { events, logs, run } = setup({
      command: "deploy",
      account: "devops",
      deployed: [
        {
          StackName: "pipeline-orders-api-infra",
          StackStatus: "UPDATE_COMPLETE",
          Tags: [{ Key: "project", Value: "pipelines" }],
        },
        {
          StackName: "pipelines-shared",
          StackStatus: "CREATE_COMPLETE",
          Tags: [{ Key: "project", Value: "pipelines" }],
        },
      ],
    });
    expect(await run()).toBe(0);
    const text = logs.join("\n");
    expect(text).toContain(
      "WARNING: pipelines-shared (CREATE_COMPLETE) is deployed but no longer synthesized: each pipeline now has its own",
    );
    expect(text).not.toContain("pipeline stack(s) are deployed but no longer synthesized");
    expect(text).toContain("This command never deletes stacks.");
    expect(events.some((e) => /delete|termination-protection|destroy/.test(e))).toBe(false);
  });

  it("is only for devops: an environment's deploy never touches the pipelines app", async () => {
    const { events, run } = setup({ command: "deploy", account: "staging" });
    expect(await run()).toBe(0);
    expect(events.some((e) => e.includes("platform/pipelines"))).toBe(false);
  });
});

describe("safety checks", () => {
  for (const command of ["bootstrap", "deploy"] as const) {
    describe(command, () => {
      it("lists the valid accounts for an unknown name, before anything runs", async () => {
        const { events, run } = setup({ command, account: "qa" });
        await expect(run()).rejects.toThrow(
          /"qa" is not an account in .*Valid accounts: devops, staging, prod\./,
        );
        expect(events).toEqual([]);
      });

      it("stops when the profile signs in to another account", async () => {
        const { events, run } = setup({ command, signedInTo: "999999999999" });
        await expect(run()).rejects.toThrow(
          /wrong account: profile company-staging signs in to account 999999999999, but staging is account 222222222222.*Nothing was changed.*--profile/,
        );
        expect(events).toEqual([STS("company-staging")]);
      });

      it("suggests aws sso login when the sign-in expired", async () => {
        const { events, run } = setup({
          command,
          overrides: { [STS("company-staging")]: EXPIRED },
        });
        await expect(run()).rejects.toThrow(
          /has expired.*Fix: run `aws sso login --profile company-staging`/,
        );
        expect(events).toEqual([STS("company-staging")]);
      });

      it("stops on a dirty working tree and says why", async () => {
        const { events, run } = setup({
          command,
          overrides: {
            "git status --porcelain": { stdout: " M platform/config/environments.ts\n?? new.ts\n" },
          },
        });
        const error = await run().catch((e: Error) => e);
        expect(String(error)).toContain("the code is not what was reviewed.");
        expect(String(error)).toContain("2 uncommitted change(s)");
        expect(String(error)).toContain("git stash -u");
        expect(String(error)).toContain("matches what was reviewed");
        expect(String(error)).toContain("--allow-dirty");
        expect(events.some((e) => e.startsWith("pnpm"))).toBe(false);
      });

      it("stops when not on main", async () => {
        const { run } = setup({
          command,
          overrides: { "git rev-parse --abbrev-ref HEAD": { stdout: "feature/x\n" } },
        });
        await expect(run()).rejects.toThrow(
          /The current branch is "feature\/x", not main.*git switch main/s,
        );
      });

      it("stops when behind origin/main", async () => {
        const { run } = setup({
          command,
          overrides: {
            "git rev-list --left-right --count HEAD...origin/main": { stdout: "0\t3\n" },
          },
        });
        await expect(run()).rejects.toThrow(
          /3 commit\(s\) behind origin\/main\. Fix: `git pull --ff-only`/,
        );
      });

      it("stops when main has commits that are not on origin/main", async () => {
        const { run } = setup({
          command,
          overrides: {
            "git rev-list --left-right --count HEAD...origin/main": { stdout: "2\t0\n" },
          },
        });
        await expect(run()).rejects.toThrow(
          /2 commit\(s\) that are not on origin\/main.*pull request/s,
        );
      });

      it("stops when origin/main can't be fetched", async () => {
        const { events, run } = setup({
          command,
          overrides: {
            "git fetch --quiet origin main": { status: 128, stderr: "fatal: unable to access\n" },
          },
        });
        await expect(run()).rejects.toThrow(
          /Could not fetch origin\/main.*fatal: unable to access/,
        );
        expect(events).not.toContain("git rev-list --left-right --count HEAD...origin/main");
      });

      it("--allow-dirty goes ahead with a loud warning once the account name is typed", async () => {
        const { events, logs, run } = setup({
          command,
          allowDirty: true,
          typed: "staging",
          overrides: { "git status --porcelain": { stdout: " M a.ts\n" } },
        });
        expect(await run()).toBe(0);
        expect(logs.join("\n")).toMatch(
          /!{78}\nWARNING: --allow-dirty: deploying code that does not match origin\/main\./,
        );
        expect(events.filter((e) => e.startsWith("ask:"))).toHaveLength(1);
        expect(events.find((e) => e.startsWith("ask:"))).toMatch(
          /With --allow-dirty, type the account name \(staging\) to go ahead:$/,
        );
        expect(events.some((e) => e.startsWith("confirm:"))).toBe(false);
        expect(events.at(-1)).toMatch(new RegExp(`^pnpm exec cdk ${command} `));
      });

      it("--allow-dirty with --yes still asks for the account name", async () => {
        const { events, logs, run } = setup({
          command,
          yes: true,
          allowDirty: true,
          typed: "staging",
          overrides: { "git status --porcelain": { stdout: " M a.ts\n" } },
        });
        expect(await run()).toBe(0);
        expect(logs).toContain("--allow-dirty: --yes does not apply; asking anyway.");
        expect(logs).not.toContain("--yes: going ahead without asking.");
        expect(events.some((e) => e.startsWith("ask:"))).toBe(true);
      });

      for (const typed of ["y", "yes", "", "prod", "Staging"]) {
        it(`--allow-dirty stops when the answer is ${JSON.stringify(typed)}, not the account name`, async () => {
          const { events, logs, run } = setup({
            command,
            yes: true,
            allowDirty: true,
            typed,
            overrides: { "git status --porcelain": { stdout: " M a.ts\n" } },
          });
          expect(await run()).toBe(1);
          expect(logs).toContain('Stopped: the answer was not "staging". Nothing was changed.');
          expect(
            events.some((e) => e.includes(`cdk ${command === "deploy" ? "deploy" : "bootstrap"} `)),
          ).toBe(false);
        });
      }

      it("refuses an account that still has example values, before anything runs", async () => {
        const { checked, events, run } = setup({
          command,
          placeholders: {
            "222222222222": [
              'Environment "staging": the account ID 222222222222 is a placeholder.',
              'Environment "staging": alertEmail "aws-alerts@example.com" is a placeholder.',
            ],
          },
        });
        const error = await run().catch((e: Error) => e);
        expect(String(error)).toContain(
          "staging still has example values in platform/config/environments.ts. Nothing was changed.",
        );
        expect(String(error)).toContain(
          '  - Environment "staging": the account ID 222222222222 is a placeholder.',
        );
        expect(String(error)).toContain('alertEmail "aws-alerts@example.com" is a placeholder.');
        expect(String(error)).toContain("Fix: edit platform/config/environments.ts");
        expect(checked[0]).toBe("222222222222");
        expect(events).toEqual([]);
      });

      it("checks the devops entry for devops", async () => {
        const { checked, events, run } = setup({
          command,
          account: "devops",
          placeholders: {
            "111111111111": ['The devops account: github.owner "example-org" is a placeholder.'],
          },
        });
        await expect(run()).rejects.toThrow(
          /devops still has example values.*\n {2}- The devops account: github\.owner "example-org"/,
        );
        expect(checked).toEqual(["111111111111"]);
        expect(events).toEqual([]);
      });
    });
  }
});
