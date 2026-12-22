# @launchway/platform-shared

Part of Launchway, which deploys TypeScript and Python projects to AWS: code Launchway's commands share. The deploy units
that get a pipeline (`findDeployUnits`), the AWS profile lookup by account ID
(`resolveProfile`), and the command runner they use to call other programs.

```ts
import { findDeployUnits } from "@launchway/platform-shared";

const units = findDeployUnits(repoRoot);
```
