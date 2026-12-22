# @launchway/pipelines

Part of Launchway, which deploys TypeScript and Python projects to AWS: the pipelines of a Launchway repository, as a CDK app.
One AWS CodePipeline per deploy unit in the devops account, with their buildspecs and the
scripts their steps run. The repository passes its config in:

```ts
import { pipelinesApp } from "@launchway/pipelines";
import { config, findRepoRoot } from "@platform/config";

pipelinesApp({ config, repoRoot: findRepoRoot(import.meta.dirname) }).app.synth();
```

`launchway-pipeline unit-projects <graph.json> <unit>` prints a deploy unit and the projects it
depends on, for a pipeline's Build step. `launchway-pipeline copy-steps <outdir>` copies the
scripts the Prepare and Deploy steps run (`scripts/stacks-for.ts`, `scripts/change-sets.ts`, shipped
as TypeScript sources) into the Build step's output, where plain `node` runs them.
