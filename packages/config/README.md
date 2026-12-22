# @launchway/config

Part of Launchway, which deploys TypeScript and Python projects to AWS: the types and checks of a Launchway repository's
config (its accounts, environments and pipelines), and how commands find the repository and its
config from the current folder. The values stay in the repository (`platform/config`):

```ts
import { defineConfig } from "@launchway/config";

export const config = defineConfig({ devops, environments, pipelines });
```

Commands use `loadRepoConfig(findRepoRoot(process.cwd()))`.

It also holds what `create-launchway` collects (`LaunchwayAnswers`, `validateAnswers`,
`configFromAnswers`) and what each account costs (`accountCosts`, `FIXED_COSTS`, `USAGE_COSTS`:
estimates with a pricing link each).
