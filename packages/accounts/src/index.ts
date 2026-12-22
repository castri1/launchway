// @launchway/accounts: every account's setup (security baseline, budget, network, event bus,
// alerts, API domain, frontend bucket, optional security modules, devops). A repository's
// platform/accounts/main.ts passes its config to accountsApp().
export {
  ACCOUNT_CONTEXT,
  ACCOUNT_VARIABLE,
  type AccountsApp,
  type AccountsAppConfig,
  type AccountsAppProps,
  accountsApp,
} from "./app.ts";
export type { PlatformStack } from "./platform-stack.ts";
