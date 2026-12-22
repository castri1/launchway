import { readFileSync } from "node:fs";
import { Ajv2020, type ErrorObject } from "ajv/dist/2020.js";
import { Duration, Stack } from "aws-cdk-lib";
import {
  Environment as AppConfigEnvironment,
  Application,
  ConfigurationContent,
  ConfigurationType,
  DeploymentStrategy,
  HostedConfiguration,
  RolloutStrategy,
} from "aws-cdk-lib/aws-appconfig";
import { Grant, type IGrantable } from "aws-cdk-lib/aws-iam";
import { Function as LambdaFunction } from "aws-cdk-lib/aws-lambda";
import { StringParameter } from "aws-cdk-lib/aws-ssm";
import { Construct } from "constructs";
import { ProjectStack } from "./app.ts";
import { domainParameters } from "./parameters.ts";

/** The environment variables `grantRead()` adds to a Lambda function: AppConfig IDs. */
export const FLAGS_APPLICATION_VARIABLE = "LAUNCHWAY_FLAGS_APPLICATION";
export const FLAGS_ENVIRONMENT_VARIABLE = "LAUNCHWAY_FLAGS_ENVIRONMENT";
export const FLAGS_PROFILE_VARIABLE = "LAUNCHWAY_FLAGS_PROFILE";

/** The name of every domain's feature-flags configuration profile in AppConfig. */
export const FLAGS_PROFILE_NAME = "feature-flags";

/** The JSON Schema of `domains/<domain>/infra/flags.json`. */
export const FLAGS_SCHEMA_FILE = new URL("../schemas/flags.schema.json", import.meta.url);

/** One flag in `flags.json`. */
export interface FlagDefinition {
  readonly description: string;
  /** The flag's value per environment name. A missing environment means off. */
  readonly environments: Readonly<Record<string, boolean>>;
}

/** The content of `domains/<domain>/infra/flags.json`. */
export interface FlagsFile {
  readonly flags: Readonly<Record<string, FlagDefinition>>;
}

let validateFlags: ((value: unknown) => boolean) & { errors?: ErrorObject[] | null };

/**
 * Checks a parsed `flags.json` against its JSON Schema (`schemas/flags.schema.json`: kebab-case
 * names of at most 64 characters, a description, boolean values) and checks that every
 * environment it names is in `environmentNames` (platform/config/environments.ts). Throws one
 * error listing every problem.
 */
export function parseFlags(
  value: unknown,
  environmentNames: readonly string[],
  source = "flags.json",
): FlagsFile {
  validateFlags ??= new Ajv2020({ allErrors: true, strict: true }).compile(
    JSON.parse(readFileSync(FLAGS_SCHEMA_FILE, "utf8")) as object,
  );
  const problems: string[] = [];
  if (!validateFlags(value)) {
    for (const error of validateFlags.errors ?? []) problems.push(describeError(error));
  } else {
    for (const [name, flag] of Object.entries((value as FlagsFile).flags)) {
      for (const environment of Object.keys(flag.environments)) {
        if (!environmentNames.includes(environment)) {
          problems.push(
            `flags.${name}.environments has "${environment}", which is not an environment in platform/config/environments.ts (${environmentNames.join(", ")})`,
          );
        }
      }
    }
  }
  if (problems.length > 0) {
    throw new Error(
      `${source} is invalid:\n- ${problems.join("\n- ")}\nSee packages/cdk-patterns/schemas/flags.schema.json.`,
    );
  }
  return value as FlagsFile;
}

/** Reads and checks `flags.json`; see `parseFlags()`. */
export function readFlagsFile(file: string, environmentNames: readonly string[]): FlagsFile {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${(error as Error).message}`);
  }
  return parseFlags(value, environmentNames, file);
}

function describeError(error: ErrorObject): string {
  const where = `flags.json${error.instancePath.replaceAll("/", ".")}`;
  if (error.keyword === "propertyNames") {
    return `${where} has a name that is not kebab-case (lowercase letters and digits separated by single dashes, at most 64 characters): "${String(error.params.propertyName)}"`;
  }
  if (error.keyword === "additionalProperties") {
    return `${where} has an unknown property "${String(error.params.additionalProperty)}"`;
  }
  return `${where} ${error.message ?? "is invalid"}`;
}

/**
 * The AppConfig feature-flags document (type `AWS.AppConfig.FeatureFlags`, version 1) of one
 * environment: every flag with its name and description, and `enabled` from `flags.json`
 * (false when the environment isn't listed). Keys are sorted so the content, and therefore the
 * hosted version, changes only when a flag does.
 */
export function featureFlagsDocument(file: FlagsFile, environment: string) {
  const names = Object.keys(file.flags).sort();
  const flags: Record<string, { name: string; description: string }> = {};
  const values: Record<string, { enabled: boolean }> = {};
  for (const name of names) {
    const flag = file.flags[name] as FlagDefinition;
    flags[name] = { name, description: flag.description };
    values[name] = { enabled: flag.environments[environment] === true };
  }
  return { version: "1", flags, values };
}

export interface DomainFlagsProps {
  /** The path of the domain's `flags.json`, such as `join(import.meta.dirname, "flags.json")`. */
  readonly file: string;
}

/**
 * A domain's feature flags in AWS AppConfig, created by the domain's own infrastructure
 * (`domains/<domain>/infra`, a `launchwayDomainApp()`): an application named after the domain,
 * an environment named after the account's environment, a `feature-flags` profile of type
 * `AWS.AppConfig.FeatureFlags` with the values of `flags.json` for this environment, and a
 * deployment of every change with an all-at-once strategy without bake time, so turning a flag
 * off (the rollback) takes effect at once. The IDs are published in SSM under
 * `/domains/<domain>/flags/` for the domain's projects (`DomainFlags.fromDomain()`).
 *
 * `flags.json` is the only source of the values: a change made in the AppConfig console is
 * replaced by the next deployment of the domain's infrastructure.
 */
export class DomainFlags extends Construct {
  /**
   * The flags of the stack's own domain, for a project to read: their IDs come from SSM during
   * deployment. A project may only read its own domain's flags, so another domain fails
   * synthesis.
   */
  static fromDomain(scope: Construct, domain: string): DomainFlagsReference {
    const stack = ProjectStack.of(scope);
    if (domain !== stack.domain) {
      throw new Error(
        `DomainFlags.fromDomain(): ${stack.domain}/${stack.project} can't read the flags of domain "${domain}". A project reads only its own domain's flags; to depend on another domain's feature, call its API or consume its events.`,
      );
    }
    return new DomainFlagsReference(scope, domain);
  }

  readonly application: Application;
  readonly environment: AppConfigEnvironment;
  readonly configuration: HostedConfiguration;
  readonly deploymentStrategy: DeploymentStrategy;
  /** The flags as read from `flags.json`. */
  readonly definitions: FlagsFile;

  constructor(scope: Construct, id: string, props: DomainFlagsProps) {
    super(scope, id);
    const stack = ProjectStack.of(this);
    if (!stack.domainInfra) {
      throw new Error(
        `DomainFlags ${id}: a domain's flags are created by its own infrastructure (domains/${stack.domain}/infra, with launchwayDomainApp()), not by project ${stack.project}. Projects read them with DomainFlags.fromDomain(scope, "${stack.domain}").grantRead(fn).`,
      );
    }
    const environmentName = stack.config.name;
    this.definitions = readFlagsFile(props.file, stack.environmentNames);

    this.application = new Application(this, "Application", {
      applicationName: stack.domain,
      description: `Feature flags of the ${stack.domain} domain (domains/${stack.domain}/infra/flags.json)`,
    });
    this.environment = new AppConfigEnvironment(this, "Environment", {
      application: this.application,
      environmentName,
      description: `${stack.domain} in ${environmentName}`,
    });
    // All at once with no bake: RolloutStrategy.ALL_AT_ONCE and AppConfig.AllAtOnce both bake
    // for 10 minutes, and a deployment in progress blocks the next one to the environment, so
    // a rollback would wait. Flags have no alarms to watch during a bake anyway.
    this.deploymentStrategy = new DeploymentStrategy(this, "AllAtOnce", {
      deploymentStrategyName: `${stack.domain}-flags-all-at-once`,
      description: "Deploys flag changes to every target at once, with no bake time",
      rolloutStrategy: RolloutStrategy.linear({
        growthFactor: 100,
        deploymentDuration: Duration.minutes(0),
        finalBakeTime: Duration.minutes(0),
      }),
    });
    this.configuration = new HostedConfiguration(this, "FeatureFlags", {
      application: this.application,
      name: FLAGS_PROFILE_NAME,
      description: `Generated from domains/${stack.domain}/infra/flags.json. Change flags there, not in the console: the next deployment replaces console changes.`,
      type: ConfigurationType.FEATURE_FLAGS,
      content: ConfigurationContent.fromInlineJson(
        JSON.stringify(featureFlagsDocument(this.definitions, environmentName)),
      ),
      deploymentStrategy: this.deploymentStrategy,
      deployTo: [this.environment],
    });

    const parameters = domainParameters(stack.domain);
    for (const [paramId, name, value, what] of [
      [
        "ApplicationId",
        parameters.flagsApplicationId,
        this.application.applicationId,
        "application",
      ],
      [
        "EnvironmentId",
        parameters.flagsEnvironmentId,
        this.environment.environmentId,
        "environment",
      ],
      [
        "ProfileId",
        parameters.flagsProfileId,
        this.configuration.configurationProfileId,
        "configuration profile",
      ],
    ] as const) {
      new StringParameter(this, paramId, {
        parameterName: name,
        stringValue: value,
        description: `The ${stack.domain} domain's feature flags: AppConfig ${what} ID`,
      });
    }
  }
}

/**
 * A domain's flags as one of its projects sees them: IDs read from SSM during deployment
 * (no lookup at synthesis), and `grantRead()`.
 */
export class DomainFlagsReference {
  readonly domain: string;
  /** Deploy-time values from `/domains/<domain>/flags/…`. */
  readonly applicationId: string;
  readonly environmentId: string;
  readonly profileId: string;
  /** The ARN that `appconfig:StartConfigurationSession` and `GetLatestConfiguration` act on. */
  readonly configurationArn: string;

  constructor(scope: Construct, domain: string) {
    const stack = Stack.of(scope);
    const parameters = domainParameters(domain);
    this.domain = domain;
    this.applicationId = StringParameter.valueForStringParameter(
      stack,
      parameters.flagsApplicationId,
    );
    this.environmentId = StringParameter.valueForStringParameter(
      stack,
      parameters.flagsEnvironmentId,
    );
    this.profileId = StringParameter.valueForStringParameter(stack, parameters.flagsProfileId);
    // Service Authorization Reference, AWS AppConfig: resource type `configuration`.
    this.configurationArn = stack.formatArn({
      service: "appconfig",
      resource: "application",
      resourceName: `${this.applicationId}/environment/${this.environmentId}/configuration/${this.profileId}`,
    });
  }

  /**
   * Allows reading the flags (`appconfig:StartConfigurationSession` and
   * `appconfig:GetLatestConfiguration`, on this domain's configuration in this environment and
   * nothing else). A Lambda function also gets the environment variables
   * `LAUNCHWAY_FLAGS_APPLICATION`, `LAUNCHWAY_FLAGS_ENVIRONMENT` and `LAUNCHWAY_FLAGS_PROFILE`,
   * which `isEnabled()` from `@launchway/flags` (or `launchway_flags.is_enabled()`) reads.
   */
  grantRead(grantee: IGrantable): Grant {
    if (grantee instanceof LambdaFunction) {
      grantee.addEnvironment(FLAGS_APPLICATION_VARIABLE, this.applicationId);
      grantee.addEnvironment(FLAGS_ENVIRONMENT_VARIABLE, this.environmentId);
      grantee.addEnvironment(FLAGS_PROFILE_VARIABLE, this.profileId);
    }
    return Grant.addToPrincipal({
      grantee,
      actions: ["appconfig:StartConfigurationSession", "appconfig:GetLatestConfiguration"],
      resourceArns: [this.configurationArn],
    });
  }
}
