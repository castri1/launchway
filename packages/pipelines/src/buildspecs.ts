/**
 * The CodeBuild buildspecs of every pipeline: one Build, then one deploy per environment. They
 * live in the pipeline definition (not in the repository at the built commit), so a change to
 * them reaches the pipelines through the `platform-pipelines` pipeline, like any other change
 * to a pipeline.
 */
import type { PipelineCompute } from "@launchway/config";
import type { DeployUnit } from "@launchway/platform-shared";
import { codeBuildComputeType, computeAlternatives } from "./compute.ts";

/** Where `install-toolchain.sh` puts Node.js, pnpm and uv. Exported again in every phase. */
const PATH_LINE = 'export PATH="/opt/launchway/bin:/opt/launchway/node/bin:$PATH"';

/** The folder, under the source root, that becomes the Build action's output artifact. */
export const BUILD_OUTPUT_DIR = ".pipeline-output";

/** The files of the build output that the deploy actions use. */
export const BUILD_OUTPUT = {
  /** The cloud assembly, with its assets: what every environment deploys. */
  assembly: "cdk.out",
  /** The repository's own CDK CLI (the `aws-cdk` package, at the version in the lockfile). */
  cli: "aws-cdk/bin/cdk",
  /** Installs Node.js in the deploy action, at the version the build used. */
  toolchain: "install-toolchain.sh",
  /** Selects one environment's stacks from the assembly. */
  stacksFor: "stacks-for.ts",
  /** Prepares, summarizes and executes the change sets of an environment that needs approval. */
  changeSets: "change-sets.ts",
} as const;

/**
 * The output variables of a Prepare action (CodeBuild exported variables), which
 * `pnpm release:approve` reads with ListActionExecutions. Keep in step with
 * packages/release/src/change-summary.ts.
 */
export const PREPARE_VARIABLES = {
  /** The change set name: `launchway-<pipeline execution ID>-<Prepare build number>`. */
  changeSet: "CHANGE_SET",
  /**
   * Each stack's change set ID (ARN), `<stack name>=<ID>` space separated: the change sets that
   * were summarized. The Deploy action gets it and executes only those.
   */
  changeSetIds: "CHANGE_SET_IDS",
  /** One line, such as `2 to add, 1 to modify (1 replacement)`. */
  totals: "CHANGE_TOTALS",
  /** The summary of every stack's changes, gzip then base64 (scripts/change-sets.ts). */
  summary: "CHANGE_SUMMARY",
} as const;

/** Variables both kinds of build set. */
const COMMON_VARIABLES = {
  CI: "true",
  NX_DAEMON: "false",
  NX_NO_CLOUD: "true",
  CDK_DISABLE_CLI_TELEMETRY: "true",
} as const;

/**
 * The compute a step runs on and where it was chosen (README.md, "Compute"). Every step prints
 * it first, and points at `setting` when it fails.
 */
export interface StepCompute {
  /** `build` (the Build action) or `deploy` (Deploy, and Prepare where an approval follows). */
  readonly step: "build" | "deploy";
  readonly compute: PipelineCompute;
  /** The unit's package.json, from the repository root: where `launchway.compute` is set. */
  readonly packageJson: string;
  /** Whether that package.json chose `compute`; otherwise it is the repository default. */
  readonly chosenByUnit: boolean;
}

/**
 * The variables that describe a step's compute. They come from platform/config and the unit's
 * package.json, both validated (`validatePipelines`, `unitCompute`), and the commands only print
 * them, quoted: nothing in them is run.
 */
export function computeVariables(c: StepCompute): Record<string, string> {
  const setting = `launchway.compute.${c.step} in ${c.packageJson}`;
  const type = codeBuildComputeType(c.compute);
  return {
    LAUNCHWAY_COMPUTE: c.compute,
    LAUNCHWAY_COMPUTE_TYPE: type,
    LAUNCHWAY_COMPUTE_FROM: c.chosenByUnit
      ? setting
      : `the repository default (platform/config pipelines.compute.${c.step})`,
    LAUNCHWAY_COMPUTE_SETTING: setting,
    LAUNCHWAY_COMPUTE_HINT: `This step ran on ${c.compute} (${type}). If the log above shows the process was killed (exit code 137, "Killed"), "JavaScript heap out of memory", "No space left on device" or "command not found", the compute may be too small or lack a tool: set ${setting} to ${computeAlternatives(c.compute)}, then merge. See platform/pipelines/README.md, "Compute".`,
  };
}

/** The tools from the image that the steps use (bash, curl, tar, sha256sum: install-toolchain.sh). */
export const IMAGE_TOOLS = ["bash", "curl", "tar", "sha256sum", "aws"] as const;

/**
 * The first commands of every step: its compute and where that was chosen, its image, and the
 * version of each tool it uses from the image (or that the image lacks it). They never fail.
 */
export const STEP_INFO_COMMANDS = [
  'echo "Compute: $LAUNCHWAY_COMPUTE ($LAUNCHWAY_COMPUTE_TYPE), from $LAUNCHWAY_COMPUTE_FROM"',
  'echo "Image: $CODEBUILD_BUILD_IMAGE"',
  `for tool in ${IMAGE_TOOLS.join(" ")}; do if command -v "$tool" >/dev/null; then echo "$tool: $("$tool" --version 2>&1 | sed -n 1p)"; else echo "$tool: not on this image"; fi; done`,
];

/**
 * Fails a step that calls the AWS CLI (Prepare and the Deploy after an approval, through
 * change-sets.ts) at once when the image has none, before anything is installed or deployed.
 */
export const AWS_CLI_CHECK =
  'if ! command -v aws >/dev/null; then echo "This step needs the AWS CLI (change-sets.ts calls aws), and the image of $LAUNCHWAY_COMPUTE ($CODEBUILD_BUILD_IMAGE) has none. Set $LAUNCHWAY_COMPUTE_SETTING to arm-small, whose image has it, then merge. See platform/pipelines/README.md, Compute."; false; fi';

/**
 * The `finally` command of every phase: when the step is failing, the hint about its compute.
 * CodeBuild runs `finally` after the phase's commands even when one failed; a phase fails when
 * any command failed, so this can't make a failed step pass, and it can't fail a passing step:
 * when the step succeeds the condition is false and `if` exits 0; otherwise `echo` exits 0.
 */
export const FAILURE_HINT =
  'if [ "$CODEBUILD_BUILD_SUCCEEDING" = 0 ]; then echo "$LAUNCHWAY_COMPUTE_HINT"; fi';

/**
 * A Build command that runs a Launchway bin when the commit being built installs it, and
 * otherwise `beforeBins`, the command the buildspec ran before Launchway's code moved to
 * packages/ (decision 0005, "Rollout"). A pipeline runs its deployed buildspec for whatever
 * commit it builds, so a revert, or a manual run of a commit from before the move, has no bins
 * and must still build. `binDir` is where the bin would be, seen from the folder the command runs
 * in. Keep the fallback while such a commit may still be built.
 */
export function binOrBeforeBins(
  bin: string,
  args: string,
  beforeBins: string,
  binDir = "node_modules/.bin",
): string {
  return `if [ -x "${binDir}/${bin}" ]; then pnpm exec ${bin} ${args}; else ${beforeBins}; fi`;
}

interface Phase {
  readonly "on-failure": "ABORT";
  readonly commands: readonly string[];
}

/** The phases, each with FAILURE_HINT as its `finally` (only the failed phase's runs it). */
function withFailureHint(phases: Record<string, Phase>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(phases).map(([name, phase]) => [name, { ...phase, finally: [FAILURE_HINT] }]),
  );
}

/**
 * The Build action: install the pinned toolchain and the locked dependencies, run lint,
 * typecheck and test for the unit and every project it depends on (from Nx's project graph),
 * synthesize the unit for every environment (cdk-nag runs then), run the template checks on its
 * `cdk.out/`, and package what the deploy actions need. It runs once per pipeline run; every
 * environment deploys its output.
 */
export function buildSpec(
  unit: Pick<DeployUnit, "name" | "root">,
  compute: StepCompute,
): Record<string, unknown> {
  const out = BUILD_OUTPUT_DIR;
  return {
    version: "0.2",
    env: {
      shell: "bash",
      variables: {
        ...COMMON_VARIABLES,
        UNIT: unit.name,
        UNIT_ROOT: unit.root,
        ...computeVariables(compute),
      },
    },
    phases: withFailureHint({
      install: {
        "on-failure": "ABORT",
        commands: [
          ...STEP_INFO_COMMANDS,
          "bash platform/pipelines/scripts/install-toolchain.sh all",
          PATH_LINE,
          // Python at the version in .python-version, managed by uv.
          "uv python install",
        ],
      },
      pre_build: {
        "on-failure": "ABORT",
        commands: [
          PATH_LINE,
          'echo "Building $UNIT at commit $CODEBUILD_RESOLVED_SOURCE_VERSION"',
          // --ignore-scripts: the source is a zip without .git, so the root `prepare` script
          // (`lefthook install`, git hooks) would fail. No dependency may run install scripts
          // anyway (`allowBuilds` in pnpm-workspace.yaml).
          "pnpm install --frozen-lockfile --ignore-scripts",
          "uv sync --locked",
        ],
      },
      build: {
        "on-failure": "ABORT",
        commands: [
          PATH_LINE,
          'pnpm exec nx graph --file="/tmp/nx-graph.json"',
          `PROJECTS="$(${binOrBeforeBins(
            "launchway-pipeline",
            'unit-projects "/tmp/nx-graph.json" "$UNIT"',
            'node platform/pipelines/scripts/unit-projects.ts "/tmp/nx-graph.json" "$UNIT"',
          )})"`,
          'echo "Lint, typecheck and test: $PROJECTS"',
          'pnpm exec nx run-many -t lint typecheck test -p "$PROJECTS" --outputStyle=static',
          // Every environment, with cdk-nag and the Launchway checks.
          'pnpm synth "$UNIT"',
          // The template checks on this unit's cdk.out only.
          `(cd "$UNIT_ROOT" && ${binOrBeforeBins(
            "launchway-check",
            "templates",
            'node "$CODEBUILD_SRC_DIR/tools/repo-checks/src/templates/main.ts"',
            "$CODEBUILD_SRC_DIR/node_modules/.bin",
          )})`,
          // What the deploy actions need, and nothing else.
          `rm -rf ${out} && mkdir -p ${out}/aws-cdk`,
          `cp -R "$UNIT_ROOT/cdk.out" ${out}/${BUILD_OUTPUT.assembly}`,
          `cp -R "$(readlink -f node_modules/aws-cdk)/." ${out}/aws-cdk/`,
          `rm -rf ${out}/aws-cdk/node_modules`,
          `cp .node-version platform/pipelines/scripts/install-toolchain.sh ${out}/`,
          // The scripts the Prepare and Deploy actions run, as BUILD_OUTPUT.stacksFor and .changeSets.
          binOrBeforeBins(
            "launchway-pipeline",
            `copy-steps ${out}`,
            `cp platform/pipelines/scripts/${BUILD_OUTPUT.stacksFor} platform/pipelines/scripts/${BUILD_OUTPUT.changeSets} ${out}/`,
          ),
          `echo '{ "type": "module" }' > ${out}/package.json`,
          `printf 'unit=%s\\ncommit=%s\\n' "$UNIT" "$CODEBUILD_RESOLVED_SOURCE_VERSION" > ${out}/build-info.txt`,
          `node ${out}/${BUILD_OUTPUT.cli} --version`,
        ],
      },
    }),
    artifacts: {
      "base-directory": out,
      files: ["**/*"],
    },
  };
}

/** Where a deploy action deploys: an environment's account, or devops for the pipelines app. */
export interface DeployTarget {
  /** The environment name, or `devops`. */
  readonly name: string;
  readonly account: string;
  readonly region: string;
}

/** The variables every action that deploys to a target has. */
function targetVariables(target: DeployTarget, compute: StepCompute): Record<string, string> {
  return {
    ...COMMON_VARIABLES,
    TARGET_NAME: target.name,
    TARGET_ACCOUNT: target.account,
    TARGET_REGION: target.region,
    ...computeVariables(compute),
  };
}

/** Selects the target's stacks from the assembly into $STACKS (one per line). */
const SELECT_STACKS = `STACKS="$(node ${BUILD_OUTPUT.stacksFor} ${BUILD_OUTPUT.assembly} "$TARGET_ACCOUNT" "$TARGET_REGION")"`;

/**
 * The change set name of this Prepare attempt, from `PIPELINE_EXECUTION_ID`, which the pipeline
 * sets to `#{codepipeline.PipelineExecutionId}`, and CodeBuild's build number of the Prepare
 * project. It is unique per attempt, so a run never executes a change set another run prepared,
 * and a retry never meets a name already used (Prepare can't delete a change set).
 */
const CHANGE_SET_LINES = [
  // An assignment fails when its command does; `export X="$(…)"` would not.
  `CHANGE_SET="$(node ${BUILD_OUTPUT.changeSets} name "$PIPELINE_EXECUTION_ID" "$CODEBUILD_BUILD_NUMBER")"`,
  "export CHANGE_SET",
];

/**
 * A deploy action: install Node.js at the build's version, select the target's stacks from the
 * cloud assembly by account and region, and deploy exactly those with the repository's CDK CLI.
 * The CodeBuild role may only assume the target account's CDK bootstrap roles, which deploy
 * the stacks and publish their assets there.
 */
export function deploySpec(target: DeployTarget, compute: StepCompute): Record<string, unknown> {
  return {
    version: "0.2",
    env: { shell: "bash", variables: targetVariables(target, compute) },
    phases: withFailureHint({
      install: {
        "on-failure": "ABORT",
        commands: [...STEP_INFO_COMMANDS, `bash ${BUILD_OUTPUT.toolchain} node`, PATH_LINE],
      },
      build: {
        "on-failure": "ABORT",
        commands: [
          PATH_LINE,
          "cat build-info.txt",
          SELECT_STACKS,
          'echo "Deploying to $TARGET_NAME ($TARGET_ACCOUNT, $TARGET_REGION):" $STACKS',
          // $STACKS is split into one argument per stack on purpose.
          `node ${BUILD_OUTPUT.cli} deploy --app ${BUILD_OUTPUT.assembly} --exclusively --require-approval never --ci --no-notices --progress events $STACKS`,
        ],
      },
    }),
  };
}

/**
 * A Prepare action, first in the stage of an environment that needs approval. With the target
 * account's change-set role (`changeSetRoleArn`, which can create and read change sets but never
 * execute them or change a stack) and the file publishing role, never the deploy role:
 * `change-sets.ts prepare` checks the stacks, publishes their assets and creates a change set
 * named after the pipeline execution and this attempt for each, then `summarize` puts what will
 * change, and each change set's ID, into the action's output variables (PREPARE_VARIABLES) for
 * the approval and the Deploy action.
 */
export function prepareSpec(
  target: DeployTarget,
  changeSetRoleArn: string,
  compute: StepCompute,
): Record<string, unknown> {
  return {
    version: "0.2",
    env: {
      shell: "bash",
      variables: { ...targetVariables(target, compute), CHANGE_SET_ROLE_ARN: changeSetRoleArn },
      "exported-variables": Object.values(PREPARE_VARIABLES),
    },
    phases: withFailureHint({
      install: {
        "on-failure": "ABORT",
        commands: [
          ...STEP_INFO_COMMANDS,
          AWS_CLI_CHECK,
          `bash ${BUILD_OUTPUT.toolchain} node`,
          PATH_LINE,
        ],
      },
      build: {
        "on-failure": "ABORT",
        commands: [
          PATH_LINE,
          "cat build-info.txt",
          ...CHANGE_SET_LINES,
          SELECT_STACKS,
          'echo "Preparing change set $CHANGE_SET in $TARGET_NAME ($TARGET_ACCOUNT, $TARGET_REGION) with $CHANGE_SET_ROLE_ARN:" $STACKS',
          `node ${BUILD_OUTPUT.changeSets} prepare ${BUILD_OUTPUT.assembly} "$TARGET_ACCOUNT" "$TARGET_REGION" "$CHANGE_SET" ${BUILD_OUTPUT.cli}`,
          `node ${BUILD_OUTPUT.changeSets} summarize ${BUILD_OUTPUT.assembly} "$TARGET_ACCOUNT" "$TARGET_REGION" "$CHANGE_SET" /tmp/change-summary`,
          `${PREPARE_VARIABLES.totals}="$(cat /tmp/change-summary/totals.txt)"`,
          `${PREPARE_VARIABLES.summary}="$(cat /tmp/change-summary/summary.b64)"`,
          `${PREPARE_VARIABLES.changeSetIds}="$(cat /tmp/change-summary/ids.txt)"`,
          `export ${PREPARE_VARIABLES.totals} ${PREPARE_VARIABLES.summary} ${PREPARE_VARIABLES.changeSetIds}`,
        ],
      },
    }),
  };
}

/**
 * The Deploy action after an approval: execute exactly the change sets Prepare created in this
 * pipeline execution and the person approved, in dependency order, with the CDK CLI's
 * `--method=execute-change-set` given each change set's ID (no synthesis, no new change set).
 * `CHANGE_SET` and `CHANGE_SET_IDS` come from the Prepare action's output variables (the
 * pipeline passes them). It checks every stack's change set before it starts, and fails without
 * deploying anything if one is missing, can no longer be executed, or isn't the one whose ID was
 * summarized. `deployRoleArn` is the target account's CDK deploy role, which reads the change
 * sets and aligns termination protection of stacks without changes; the CDK CLI assumes it too.
 */
export function executeSpec(
  target: DeployTarget,
  deployRoleArn: string,
  compute: StepCompute,
): Record<string, unknown> {
  return {
    version: "0.2",
    env: {
      shell: "bash",
      variables: { ...targetVariables(target, compute), DEPLOY_ROLE_ARN: deployRoleArn },
    },
    phases: withFailureHint({
      install: {
        "on-failure": "ABORT",
        commands: [
          ...STEP_INFO_COMMANDS,
          AWS_CLI_CHECK,
          `bash ${BUILD_OUTPUT.toolchain} node`,
          PATH_LINE,
        ],
      },
      build: {
        "on-failure": "ABORT",
        commands: [
          PATH_LINE,
          "cat build-info.txt",
          'if [ -z "$CHANGE_SET" ] || [ -z "$CHANGE_SET_IDS" ]; then echo "CHANGE_SET and CHANGE_SET_IDS must come from this stage\'s Prepare action."; false; fi',
          'echo "Deploying the approved change set $CHANGE_SET to $TARGET_NAME ($TARGET_ACCOUNT, $TARGET_REGION):" $CHANGE_SET_IDS',
          `node ${BUILD_OUTPUT.changeSets} execute ${BUILD_OUTPUT.assembly} "$TARGET_ACCOUNT" "$TARGET_REGION" "$CHANGE_SET" ${BUILD_OUTPUT.cli}`,
        ],
      },
    }),
  };
}
