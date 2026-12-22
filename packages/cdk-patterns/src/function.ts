import { Duration, Fn, RemovalPolicy, Stack } from "aws-cdk-lib";
import type { Alarm } from "aws-cdk-lib/aws-cloudwatch";
import { type ISecurityGroup, type IVpc, SecurityGroup, Vpc } from "aws-cdk-lib/aws-ec2";
import { Policy, PolicyStatement, Role, ServicePrincipal } from "aws-cdk-lib/aws-iam";
import {
  Architecture,
  Function as LambdaFunction,
  LoggingFormat,
  RuntimeFamily,
  Tracing,
} from "aws-cdk-lib/aws-lambda";
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";
import { StringParameter } from "aws-cdk-lib/aws-ssm";
import { Construct } from "constructs";
import { errorCountAlarm } from "./alarms.ts";
import { ProjectStack } from "./app.ts";
import { type FunctionCode, PYTHON_RUNTIME } from "./code.ts";
import { PLATFORM_AZ_COUNT, platformParameters } from "./parameters.ts";
import { suppress } from "./suppress.ts";

export interface ProjectFunctionProps {
  /** The code, from `nodeCode()` or `pythonCode()`. */
  readonly code: FunctionCode;
  readonly description?: string;
  /** Environment variables. Never put secrets here: read them from Secrets Manager. */
  readonly environment?: Record<string, string>;
  /** Default: 256 MB. */
  readonly memorySize?: number;
  /**
   * Default: 30 seconds. A function behind `ProjectApi` must stay under API Gateway's 29-second
   * integration timeout (`addRoute()` fails otherwise); 10 seconds suits most API handlers.
   */
  readonly timeout?: Duration;
  /** How long logs are kept. Default: one month. */
  readonly logRetention?: RetentionDays;
  /** Sends traces to X-Ray, billed per trace after the free tier. Default: off. */
  readonly tracing?: boolean;
  /**
   * Runs the function in the account's private subnets, with its own security group. Only for
   * functions that reach something private in the VPC, such as a database: with NAT off, a
   * function in the VPC can't reach the internet or most AWS services. Default: false.
   */
  readonly inVpc?: boolean;
  /**
   * Creates the error alarm: it fires when the function fails at least once in 5 minutes (an
   * error it throws, a timeout, running out of memory) and notifies the account's alerts topic
   * ($0.10 a month after the account's first 10 alarms). Default: true.
   */
  readonly alarms?: boolean;
}

/**
 * A Lambda function with Launchway's defaults: ARM64, JSON logs in its own log group kept for
 * one month, a role that can only write those logs, and an alarm on its errors that notifies the
 * account's alerts topic. Grant it anything else with the resources' `grant…` methods.
 */
export class ProjectFunction extends LambdaFunction {
  readonly serviceRole: Role;
  /** The alarm on the function's `Errors` metric, unless `alarms: false`. */
  readonly errorAlarm?: Alarm;

  constructor(scope: Construct, id: string, props: ProjectFunctionProps) {
    const production = Stack.of(scope) instanceof ProjectStack && ProjectStack.of(scope).production;
    const logGroup = new LogGroup(scope, `${id}Logs`, {
      retention: props.logRetention ?? RetentionDays.ONE_MONTH,
      removalPolicy: production ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
    });
    const role = new Role(scope, `${id}Role`, {
      assumedBy: new ServicePrincipal("lambda.amazonaws.com"),
      description: `Runs the Lambda function ${pathInStack(scope, id)}`,
    });
    logGroup.grantWrite(role);

    let network: { vpc: IVpc; securityGroup: SecurityGroup; access: Policy } | undefined;
    if (props.inVpc) {
      const vpc = platformVpc(scope);
      const securityGroup = new SecurityGroup(scope, `${id}SecurityGroup`, {
        vpc,
        description: `Lambda ${id}`,
        allowAllOutbound: true,
      });
      // Only the network-interface actions Lambda needs to attach the function to the VPC
      // (Lambda developer guide, "Giving Lambda functions access to resources in an Amazon VPC").
      // Not AWSLambdaVPCAccessExecutionRole: it also allows writing to every log group.
      const vpcAccess = new Policy(scope, `${id}VpcAccess`, {
        statements: [
          new PolicyStatement({
            actions: [
              "ec2:CreateNetworkInterface",
              "ec2:DescribeNetworkInterfaces",
              "ec2:DescribeSubnets",
              "ec2:DeleteNetworkInterface",
              "ec2:AssignPrivateIpAddresses",
              "ec2:UnassignPrivateIpAddresses",
            ],
            resources: ["*"],
          }),
        ],
      });
      vpcAccess.attachToRole(role);
      suppress(
        vpcAccess,
        "AwsSolutions-IAM5[Resource::*]",
        "Lambda's VPC documentation requires these six EC2 network-interface actions on all resources: the Describe actions have no resource-level permissions, and Lambda creates the interfaces before their IDs exist.",
      );
      network = { vpc, securityGroup, access: vpcAccess };
    }

    const isNode = props.code.runtime.family === RuntimeFamily.NODEJS;
    const pinnedPython = props.code.runtime.name === PYTHON_RUNTIME.name;
    super(scope, id, {
      code: props.code.code,
      runtime: props.code.runtime,
      handler: props.code.handler,
      architecture: Architecture.ARM_64,
      role,
      logGroup,
      loggingFormat: LoggingFormat.JSON,
      memorySize: props.memorySize ?? 256,
      timeout: props.timeout ?? Duration.seconds(30),
      tracing: props.tracing ? Tracing.ACTIVE : Tracing.DISABLED,
      environment: {
        ...(isNode ? { NODE_OPTIONS: "--enable-source-maps" } : {}),
        ...props.environment,
      },
      ...(props.description !== undefined ? { description: props.description } : {}),
      ...(network
        ? {
            vpc: network.vpc,
            vpcSubnets: { subnets: network.vpc.privateSubnets },
            securityGroups: [network.securityGroup],
          }
        : {}),
    });
    this.serviceRole = role;
    if (props.alarms ?? true) {
      this.errorAlarm = errorCountAlarm(
        this,
        "ErrorAlarm",
        this.metricErrors(),
        `${this.node.path}: the Lambda function failed (an error it threw, a timeout or no memory left). Read its logs.`,
      );
    }
    // Lambda checks the role's network-interface permissions when it creates the function.
    if (network) this.node.addDependency(network.access);
    if (pinnedPython) {
      suppress(
        this,
        "AwsSolutions-L1",
        "The uv workspace pins Python 3.15 (.python-version, requires-python), and Lambda must run the version the code is tested with. Move to a newer runtime together with the workspace.",
      );
    }
  }
}

/** `Invoices/Function` for a function `Function` inside the construct `Invoices` of a stack. */
function pathInStack(scope: Construct, id: string): string {
  const stack = Stack.of(scope);
  const parts = scope.node.scopes.slice(scope.node.scopes.indexOf(stack) + 1).map((s) => s.node.id);
  return [...parts, id].join("/");
}

/**
 * A Lambda function in the account's private subnets, with its own security group. Use it only
 * when the function must reach something private in the VPC (design.md section 5, "Network").
 * Allow traffic with `fn.connections`, such as `database.connections.allowDefaultPortFrom(fn)`.
 */
export class VpcLambda extends ProjectFunction {
  constructor(scope: Construct, id: string, props: Omit<ProjectFunctionProps, "inVpc">) {
    super(scope, id, { ...props, inVpc: true });
  }

  /** The function's own security group. */
  get securityGroup(): ISecurityGroup {
    const group = this.connections.securityGroups[0];
    if (!group) throw new Error(`${this.node.path} has no security group.`);
    return group;
  }
}

/**
 * The account's VPC, read from SSM Parameter Store during deployment (no lookup at synth time).
 * There is one per stack. Its private subnets are the ones in
 * `/platform/network/private-subnet-ids`. The subnets' `availabilityZone` is a placeholder
 * (`Fn::GetAZs`); use `platformAvailabilityZones()` when the real zones matter.
 */
export function platformVpc(scope: Construct): IVpc {
  const stack = Stack.of(scope);
  const id = "LaunchwayPlatformVpc";
  const existing = stack.node.tryFindChild(id) as PlatformNetwork | undefined;
  return (existing ?? new PlatformNetwork(stack, id)).vpc;
}

/** The Availability Zones of the account's VPC, from `/platform/network/availability-zones`. */
export function platformAvailabilityZones(scope: Construct): string[] {
  return Fn.split(
    ",",
    StringParameter.valueForStringParameter(Stack.of(scope), platformParameters.availabilityZones),
    PLATFORM_AZ_COUNT,
  );
}

class PlatformNetwork extends Construct {
  readonly vpc: IVpc;

  constructor(scope: Construct, id: string) {
    super(scope, id);
    const read = (name: string) => StringParameter.valueForStringParameter(this, name);
    const azs = Fn.getAzs();
    this.vpc = Vpc.fromVpcAttributes(this, "Vpc", {
      vpcId: read(platformParameters.vpcId),
      // Only used for the subnets' metadata; reading the real zones here would add an SSM
      // parameter that nothing in the template references.
      availabilityZones: Array.from({ length: PLATFORM_AZ_COUNT }, (_, i) => Fn.select(i, azs)),
      privateSubnetIds: Fn.split(",", read(platformParameters.privateSubnetIds), PLATFORM_AZ_COUNT),
    });
  }
}
