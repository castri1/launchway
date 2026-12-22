/**
 * Entry point of `pnpm account:bootstrap <account>` and `pnpm account:deploy <account>`.
 *
 *   node packages/accounts/scripts/account.ts <bootstrap|deploy> <account> [--yes] [--allow-dirty] [--profile <name>]
 *
 * Run by a person from a laptop, never by an agent or CI (AGENTS.md, hard rule 1).
 */
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  type Account,
  type DevopsAccount,
  type EnvironmentConfig,
  findPlaceholders,
  findRepoRoot,
  loadRepoConfig,
} from "@launchway/config";
import { awsConfigPath } from "@launchway/platform-shared";
import { type AccountApp, parseArgs, runBootstrap, runDeploy } from "./commands.ts";
import { processRunner, terminalPrompter } from "./runner.ts";

/** The account CDK app (platform/accounts/main.ts) and how it selects one account. */
export const accountApp = (root: string): AccountApp => ({
  cwd: path.join(root, "platform", "accounts"),
  app: "node main.ts",
  selectArgs: (name) => ["--context", `account=${name}`],
  outdir: (name) => `cdk.deploy/${name}`,
});

/**
 * The pipelines CDK app (platform/pipelines/main.ts), which `account:deploy devops` deploys after
 * the account stacks. It is run by path; every stack it has is for devops.
 */
export const pipelinesApp = (root: string): AccountApp => ({
  cwd: path.join(root, "platform", "pipelines"),
  app: "node main.ts",
  selectArgs: () => [],
  outdir: (name) => `cdk.deploy/${name}`,
});

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2));
  // The repository the command runs in (pnpm runs root scripts from the root), and its config.
  const root = findRepoRoot(process.cwd());
  const { devops, environments } = await loadRepoConfig(root);
  const deps = {
    runner: processRunner(root),
    prompter: terminalPrompter(),
    log: (line: string) => console.log(line),
    root,
    config: { devops, environments },
    app: accountApp(root),
    pipelinesApp: pipelinesApp(root),
    readFile: (file: string) => readFileSync(file, "utf8"),
    appendFile: (file: string, text: string) => {
      mkdirSync(path.dirname(file), { recursive: true });
      appendFileSync(file, text);
    },
    now: () => new Date(),
    // The commands pass back the entries of `devops` and `environments` given in `config` above.
    findPlaceholders: (account: Account) =>
      findPlaceholders(account as EnvironmentConfig | DevopsAccount),
    configPath: awsConfigPath(process.env, homedir()),
    choicesPath: path.join(root, ".launchway", "profiles.local.json"),
  };
  return options.command === "bootstrap" ? runBootstrap(options, deps) : runDeploy(options, deps);
}

if (import.meta.main) {
  const name = process.argv[2] === "bootstrap" ? "account:bootstrap" : "account:deploy";
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(`${name}: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
