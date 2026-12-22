/**
 * The account commands start programs and ask questions through `@launchway/platform-shared`;
 * this file re-exports it so the commands' imports stay as they are.
 */
export type {
  CommandRunner,
  Prompter,
  RunOptions,
  RunResult,
} from "@launchway/platform-shared";
export { childEnv, processRunner, terminalPrompter } from "@launchway/platform-shared";
