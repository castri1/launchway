import type { NatMode } from "@launchway/config";
import { describe, expect, it } from "vitest";
import {
  environments,
  resourcesOfType,
  synth,
  type Template,
  withEnvironment,
} from "./test-helpers.ts";

/**
 * The address plan (design.md section 5, "Network"). A CDK upgrade or a code change that moves
 * any subnet fails here: moving a subnet means replacing it and everything in it. The fourth,
 * reserved zone keeps 10.x.3.0/24, 10.x.128.0/19 and 10.x.184.0/21 free.
 */
const ADDRESS_PLAN: Record<string, Record<string, [string, string]>> = {
  staging: {
    VpcPublicSubnet1Subnet5C2D37C4: ["10.10.0.0/24", "us-east-1a"],
    VpcPublicSubnet2Subnet691E08A3: ["10.10.1.0/24", "us-east-1b"],
    VpcPublicSubnet3SubnetBE12F0B6: ["10.10.2.0/24", "us-east-1c"],
    VpcPrivateSubnet1Subnet536B997A: ["10.10.32.0/19", "us-east-1a"],
    VpcPrivateSubnet2Subnet3788AAA1: ["10.10.64.0/19", "us-east-1b"],
    VpcPrivateSubnet3SubnetF258B56E: ["10.10.96.0/19", "us-east-1c"],
    VpcIsolatedSubnet1SubnetE48C5737: ["10.10.160.0/21", "us-east-1a"],
    VpcIsolatedSubnet2Subnet16364B91: ["10.10.168.0/21", "us-east-1b"],
    VpcIsolatedSubnet3Subnet6840A2D4: ["10.10.176.0/21", "us-east-1c"],
  },
  prod: {
    VpcPublicSubnet1Subnet5C2D37C4: ["10.20.0.0/24", "us-east-1a"],
    VpcPublicSubnet2Subnet691E08A3: ["10.20.1.0/24", "us-east-1b"],
    VpcPublicSubnet3SubnetBE12F0B6: ["10.20.2.0/24", "us-east-1c"],
    VpcPrivateSubnet1Subnet536B997A: ["10.20.32.0/19", "us-east-1a"],
    VpcPrivateSubnet2Subnet3788AAA1: ["10.20.64.0/19", "us-east-1b"],
    VpcPrivateSubnet3SubnetF258B56E: ["10.20.96.0/19", "us-east-1c"],
    VpcIsolatedSubnet1SubnetE48C5737: ["10.20.160.0/21", "us-east-1a"],
    VpcIsolatedSubnet2Subnet16364B91: ["10.20.168.0/21", "us-east-1b"],
    VpcIsolatedSubnet3Subnet6840A2D4: ["10.20.176.0/21", "us-east-1c"],
  },
};

function subnets(template: Template): Record<string, [string, string]> {
  return Object.fromEntries(
    resourcesOfType(template, "AWS::EC2::Subnet").map(([id, r]) => [
      id,
      [r.Properties?.CidrBlock as string, r.Properties?.AvailabilityZone as string],
    ]),
  );
}

function network(env: string, nat: NatMode): Template {
  const stack = `platform-network-${env}`;
  const synthesized = synth({ only: env, environments: withEnvironment(env, { nat }) }).get(stack);
  if (!synthesized) throw new Error(`${stack} was not synthesized`);
  return synthesized.template;
}

/** True for what a NAT mode may change: NAT gateways, their addresses, and routes through them. */
function isNatResource(r: { Type: string; Properties?: Record<string, unknown> }): boolean {
  return (
    r.Type === "AWS::EC2::NatGateway" ||
    r.Type === "AWS::EC2::EIP" ||
    (r.Type === "AWS::EC2::Route" && r.Properties?.NatGatewayId !== undefined)
  );
}

/** The template without NAT resources, and without references to them in `DependsOn`. */
function withoutNat(template: Template): Template {
  const natIds = new Set(
    Object.entries(template.Resources)
      .filter(([, r]) => isNatResource(r))
      .map(([id]) => id),
  );
  const resources = Object.fromEntries(
    Object.entries(template.Resources)
      .filter(([id]) => !natIds.has(id))
      .map(([id, r]) => {
        const { DependsOn, ...rest } = r as typeof r & { DependsOn?: string | string[] };
        if (DependsOn === undefined) return [id, rest];
        const kept = [DependsOn].flat().filter((d) => !natIds.has(d));
        return [id, kept.length > 0 ? { ...rest, DependsOn: kept } : rest];
      }),
  );
  return { ...template, Resources: resources };
}

describe("the address plan", () => {
  const all = synth();

  for (const env of environments) {
    it(`pins every subnet's range and zone in ${env.name}`, () => {
      const template = all.get(`platform-network-${env.name}`)?.template;
      expect(template).toBeDefined();
      expect(subnets(template as Template)).toEqual(ADDRESS_PLAN[env.name]);
    });

    it(`publishes the zones and private subnets of ${env.name} in the same order`, () => {
      const template = all.get(`platform-network-${env.name}`)?.template as Template;
      const parameters = Object.fromEntries(
        resourcesOfType(template, "AWS::SSM::Parameter").map(([, r]) => [
          r.Properties?.Name,
          r.Properties?.Value,
        ]),
      );
      expect(parameters["/platform/network/availability-zones"]).toBe(
        "us-east-1a,us-east-1b,us-east-1c",
      );
      expect(parameters["/platform/network/private-subnet-ids"]).toEqual({
        "Fn::Join": [
          ",",
          [
            { Ref: "VpcPrivateSubnet1Subnet536B997A" },
            { Ref: "VpcPrivateSubnet2Subnet3788AAA1" },
            { Ref: "VpcPrivateSubnet3SubnetF258B56E" },
          ],
        ],
      });
      expect(parameters["/platform/network/vpc-id"]).toEqual({ Ref: "Vpc8378EB38" });
    });
  }

  it("never changes the zone list in the config (CDK appends the reserved zone to its copy)", () => {
    for (const env of environments) expect(env.availabilityZones).toBeUndefined();
    const zones = ["us-east-1a", "us-east-1b", "us-east-1c"] as const;
    const list = withEnvironment("staging", { availabilityZones: zones });
    synth({ only: "staging", environments: list });
    expect(list[0]?.availabilityZones).toEqual(["us-east-1a", "us-east-1b", "us-east-1c"]);
  });

  it("has S3 and DynamoDB gateway endpoints on the private and isolated route tables", () => {
    const template = all.get("platform-network-staging")?.template as Template;
    const endpoints = resourcesOfType(template, "AWS::EC2::VPCEndpoint");
    expect(endpoints).toHaveLength(2);
    for (const [, endpoint] of endpoints) {
      expect(endpoint.Properties?.VpcEndpointType).toBe("Gateway");
      const tables = ((endpoint.Properties?.RouteTableIds ?? []) as { Ref: string }[]).map(
        (t) => t.Ref,
      );
      expect(tables).toHaveLength(6);
      expect(tables.every((t) => /^Vpc(Private|Isolated)Subnet\dRouteTable/.test(t))).toBe(true);
    }
  });
});

describe("NAT modes", () => {
  const templates = {
    none: network("staging", "none"),
    single: network("staging", "single"),
    regional: network("staging", "regional"),
  };

  it("none: no NAT and no internet route from private subnets", () => {
    expect(resourcesOfType(templates.none, "AWS::EC2::NatGateway")).toHaveLength(0);
    expect(resourcesOfType(templates.none, "AWS::EC2::EIP")).toHaveLength(0);
    const defaultRoutes = resourcesOfType(templates.none, "AWS::EC2::Route").map(([id]) => id);
    expect(defaultRoutes.every((id) => id.startsWith("VpcPublicSubnet"))).toBe(true);
  });

  it("single: one zonal NAT gateway in the first public subnet for all three zones", () => {
    const nats = resourcesOfType(templates.single, "AWS::EC2::NatGateway");
    expect(nats).toHaveLength(1);
    expect(nats[0]?.[1].Properties?.SubnetId).toEqual({ Ref: "VpcPublicSubnet1Subnet5C2D37C4" });
    const viaNat = resourcesOfType(templates.single, "AWS::EC2::Route").filter(
      ([, r]) => r.Properties?.NatGatewayId !== undefined,
    );
    expect(viaNat).toHaveLength(3);
  });

  it("regional: one regional NAT gateway at VPC level, with no subnet or fixed address", () => {
    const nats = resourcesOfType(templates.regional, "AWS::EC2::NatGateway");
    expect(nats).toHaveLength(1);
    const properties = nats[0]?.[1].Properties ?? {};
    expect(properties.AvailabilityMode).toBe("regional");
    expect(properties.VpcId).toEqual({ Ref: "Vpc8378EB38" });
    expect(properties.SubnetId).toBeUndefined();
    expect(resourcesOfType(templates.regional, "AWS::EC2::EIP")).toHaveLength(0);
    const viaNat = resourcesOfType(templates.regional, "AWS::EC2::Route").filter(
      ([, r]) => r.Properties?.NatGatewayId !== undefined,
    );
    expect(viaNat).toHaveLength(3);
  });

  it("switching modes changes only NAT resources and their routes, never subnets", () => {
    for (const mode of ["single", "regional"] as const) {
      expect(subnets(templates[mode])).toEqual(ADDRESS_PLAN.staging);
      expect(withoutNat(templates[mode])).toEqual(withoutNat(templates.none));
    }
  });
});
