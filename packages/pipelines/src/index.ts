// @launchway/pipelines: one AWS CodePipeline per deploy unit, in the devops account. A
// repository's platform/pipelines/main.ts passes its config to pipelinesApp().
export {
  type PipelinesApp,
  type PipelinesAppConfig,
  type PipelinesAppProps,
  pipelinesApp,
} from "./app.ts";
export { BUILD_OUTPUT, PREPARE_VARIABLES } from "./buildspecs.ts";
export { UnitPipelineStack } from "./pipeline.ts";
