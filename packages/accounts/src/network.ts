import { PLATFORM_AZ_COUNT, platformParameters, suppress } from "@launchway/cdk-patterns";
import { availabilityZonesOf, type EnvironmentConfig, type NatMode } from "@launchway/config";
import { Fn, Validations } from "aws-cdk-lib";
import {
  GatewayVpcEndpointAwsService,
  IpAddresses,
  NatProvider,
  SubnetType,
  Vpc,
  type VpcProps,
} from "aws-cdk-lib/aws-ec2";
import type { Construct } from "constructs";
import { PlatformStack } from "./platform-stack.ts";
import type { EnvironmentTarget } from "./targets.ts";

/** Subnet groups in allocation order. Their order and sizes fix every subnet's address range. */
export const SUBNETS = [
  // No public IP for anything launched there by default: load balancers get their own.
  { name: "Public", subnetType: SubnetType.PUBLIC, cidrMask: 24, mapPublicIpOnLaunch: false },
  { name: "Private", subnetType: SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 19 },
  { name: "Isolated", subnetType: SubnetType.PRIVATE_ISOLATED, cidrMask: 21 },
] as const;

/** Zones reserved from the start, so adding one later doesn't move existing subnets. */
export const RESERVED_AZS = 1;

/**
 * The NAT settings for a mode (design.md section 5, "Controlling the NAT cost"). Only these
 * differ between modes; the subnets are the same in all three.
 *
 * - `none`: no NAT. Private subnets keep the "Private" type (so switching never touches them)
 *   but get no default route: they reach S3 and DynamoDB only, through the gateway endpoints.
 * - `single`: one zonal NAT gateway in the first public subnet, shared by every zone.
 * - `regional`: one regional NAT gateway (availability mode `regional`, launched by AWS in
 *   late 2025; CDK 2.279 supports it with `NatProvider.regionalGateway()`). It needs no public
 *   subnet, expands to every zone with workloads, and AWS allocates its addresses.
 */
export function natProps(
  mode: NatMode,
): Pick<VpcProps, "natGateways" | "natGatewayProvider" | "natGatewaySubnets"> {
  switch (mode) {
    case "none":
      return { natGateways: 0 };
    case "single":
      return {
        natGateways: 1,
        natGatewayProvider: NatProvider.gateway(),
        natGatewaySubnets: { subnetGroupName: "Public" },
      };
    case "regional":
      return { natGatewayProvider: NatProvider.regionalGateway() };
    default:
      throw new Error(`Unknown NAT mode "${mode as string}": use "none", "single" or "regional".`);
  }
}

/**
 * The account's VPC (design.md section 5, "Network"): the environment's /16 across three
 * zones with a fourth reserved, public /24, private /19 and isolated /21 subnets, free gateway
 * endpoints for S3 and DynamoDB, and the NAT mode from the config.
 *
 * VPC flow logs are left out on purpose: they are not free (CloudWatch Logs ingestion or S3
 * storage per GB), and nothing that costs extra is forced (design.md section 5, "What costs
 * money"). Add them as an optional module if they are wanted.
 */
export class NetworkStack extends PlatformStack {
  readonly vpc: Vpc;
  /** The zones in use, in subnet order. */
  readonly zones: string[];

  constructor(scope: Construct, target: EnvironmentTarget) {
    super(scope, { target, part: "network", description: "VPC, subnets and endpoints" });
    const env: EnvironmentConfig = target.settings;

    // CDK appends the reserved zones to the list it receives, so the VPC gets its own copy:
    // VPCs sharing one list would get shifted addresses (design.md section 5, "Network").
    this.zones = availabilityZonesOf(env);
    const endpointSubnets = [
      { subnetType: SubnetType.PRIVATE_WITH_EGRESS },
      { subnetType: SubnetType.PRIVATE_ISOLATED },
    ];
    this.vpc = new Vpc(this, "Vpc", {
      vpcName: "platform",
      ipAddresses: IpAddresses.cidr(env.cidr),
      availabilityZones: [...this.zones],
      reservedAzs: RESERVED_AZS,
      subnetConfiguration: [...SUBNETS],
      ...natProps(env.nat),
      // Removes the default security group's rules (free; checked by Security Hub EC2.2).
      restrictDefaultSecurityGroup: true,
      gatewayEndpoints: {
        S3: { service: GatewayVpcEndpointAwsService.S3, subnets: endpointSubnets },
        DynamoDB: { service: GatewayVpcEndpointAwsService.DYNAMODB, subnets: endpointSubnets },
      },
    });
    // The function behind restrictDefaultSecurityGroup keeps its logs one month, not forever.
    this.keepCustomResourceProviderLogs();
    // The zones are fixed on purpose: the address plan pins each subnet to its zone.
    Validations.of(this.vpc).acknowledge({
      id: "CloudFormation-Validate::W3010",
      reason:
        "Availability Zones come from platform/config and are pinned by the address plan test, so no subnet moves.",
    });
    suppress(
      this.vpc,
      "AwsSolutions-VPC7",
      "VPC flow logs cost CloudWatch Logs or S3 per GB and nothing that costs extra is forced (design.md section 5); they can be added as an optional module.",
    );

    const privateZones = this.vpc.privateSubnets.map((s) => s.availabilityZone);
    if (
      privateZones.length !== PLATFORM_AZ_COUNT ||
      privateZones.some((z, i) => z !== this.zones[i])
    ) {
      throw new Error(
        `NetworkStack: expected ${PLATFORM_AZ_COUNT} private subnets in ${this.zones.join(", ")}, got ${privateZones.join(", ")}.`,
      );
    }

    this.publish(
      "VpcIdParameter",
      platformParameters.vpcId,
      this.vpc.vpcId,
      "ID of the account's VPC.",
    );
    this.publish(
      "PrivateSubnetIdsParameter",
      platformParameters.privateSubnetIds,
      Fn.join(
        ",",
        this.vpc.privateSubnets.map((s) => s.subnetId),
      ),
      "Private subnet IDs, comma-separated, in the order of /platform/network/availability-zones.",
    );
    this.publish(
      "AvailabilityZonesParameter",
      platformParameters.availabilityZones,
      this.zones.join(","),
      "Availability Zones of the VPC, comma-separated.",
    );
  }
}
