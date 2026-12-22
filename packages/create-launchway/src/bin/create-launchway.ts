#!/usr/bin/env node
/**
 * `create-launchway <name> [options]` (`npx create-launchway`, `pnpm create launchway`): creates
 * a new Launchway repository. `--help` needs no AWS, GitHub or network.
 */
import { processDeps, run } from "../cli.ts";

process.exitCode = await run(process.argv.slice(2), processDeps());
