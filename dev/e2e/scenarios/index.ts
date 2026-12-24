/** Every scenario of `pnpm e2e`, in the order they run. */
import type { Scenario } from "../lib.ts";
import { allGenerators } from "./all-generators.ts";
import { create } from "./create.ts";
import { dryRuns } from "./dry-runs.ts";
import { example } from "./example.ts";
import { generators } from "./generators.ts";
import { githubSetup } from "./github-setup.ts";
import { install } from "./install.ts";
import { production } from "./production.ts";
import { terminal } from "./terminal.ts";
import { update } from "./update.ts";

export const SCENARIOS: readonly Scenario[] = [
  install,
  generators,
  dryRuns,
  create,
  githubSetup,
  allGenerators,
  update,
  example,
  terminal,
  production,
];
