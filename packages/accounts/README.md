# @launchway/accounts

Part of Launchway, which deploys TypeScript and Python projects to AWS: the account setup of a Launchway repository, as a CDK
app. Security baseline, budget, network, event bus, alerts, API domain, frontend bucket, the
optional security modules and the devops account. The repository passes its config in:

```ts
import { accountsApp } from "@launchway/accounts";
import { config } from "@platform/config";

accountsApp({ config }).app.synth();
```

`launchway-account bootstrap|deploy <account>` bootstraps or deploys one account from a laptop.
Only a person runs it, signed in to that account: agents and CI never do.
