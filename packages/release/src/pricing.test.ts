import { describe, expect, it } from "vitest";
import {
  buildCost,
  computeOf,
  ec2BilledMinutes,
  isEc2,
  isMicroVm,
  median,
  microVmBilledSeconds,
  microVmPerSecond,
  nextCompute,
} from "./pricing.ts";

describe("EC2 billing", () => {
  it("bills every started minute", () => {
    expect(ec2BilledMinutes(0)).toBe(0);
    expect(ec2BilledMinutes(1)).toBe(1);
    expect(ec2BilledMinutes(60)).toBe(1);
    expect(ec2BilledMinutes(60.1)).toBe(2);
    expect(ec2BilledMinutes(340)).toBe(6);
  });

  it("prices arm-small at $0.0034 and arm-medium at $0.007 a started minute", () => {
    expect(buildCost("arm-small", 12)).toBeCloseTo(0.0034, 10);
    expect(buildCost("arm-small", 75)).toBeCloseTo(0.0068, 10);
    expect(buildCost("arm-small", 340)).toBeCloseTo(0.0204, 10);
    expect(buildCost("arm-medium", 61)).toBeCloseTo(0.014, 10);
  });
});

describe("MicroVM billing", () => {
  it("bills whole seconds, at least 60", () => {
    expect(microVmBilledSeconds(0)).toBe(60);
    expect(microVmBilledSeconds(10)).toBe(60);
    expect(microVmBilledSeconds(60)).toBe(60);
    expect(microVmBilledSeconds(74.2)).toBe(75);
  });

  it("prices the base size: vCPUs × $0.0000332333 + GiB × $0.0000044 a second", () => {
    expect(microVmPerSecond("microvm-512mb")).toBeCloseTo(
      0.25 * 0.0000332333 + 0.5 * 0.0000044,
      12,
    );
    expect(microVmPerSecond("microvm-8gb")).toBeCloseTo(4 * 0.0000332333 + 8 * 0.0000044, 12);
    // The README's per-minute figures: 512mb $0.00063, 8gb $0.0101.
    expect(buildCost("microvm-512mb", 60)).toBeCloseTo(0.00063, 5);
    expect(buildCost("microvm-8gb", 60)).toBeCloseTo(0.0101, 4);
    // A 10 s step still pays the 60 s minimum; 340 s pays 340 s.
    expect(buildCost("microvm-512mb", 10)).toBe(buildCost("microvm-512mb", 60));
    expect(buildCost("microvm-512mb", 340)).toBeCloseTo(
      340 * microVmPerSecond("microvm-512mb"),
      12,
    );
  });

  it("has no price for an unknown compute", () => {
    expect(buildCost("LINUX_CONTAINER/BUILD_GENERAL1_LARGE", 60)).toBeUndefined();
  });
});

describe("computeOf", () => {
  it("names the CodeBuild environments of the pipeline computes", () => {
    expect(computeOf("ARM_CONTAINER", "BUILD_GENERAL1_SMALL")).toBe("arm-small");
    expect(computeOf("ARM_CONTAINER", "BUILD_GENERAL1_MEDIUM")).toBe("arm-medium");
    expect(computeOf("ARM_LAMBDA_MICROVM", "BUILD_MICROVM_BASE_512MB")).toBe("microvm-512mb");
    expect(computeOf("ARM_LAMBDA_MICROVM", "BUILD_MICROVM_BASE_8GB")).toBe("microvm-8gb");
  });

  it("keeps anything else as type/computeType", () => {
    expect(computeOf("LINUX_CONTAINER", "BUILD_GENERAL1_SMALL")).toBe(
      "LINUX_CONTAINER/BUILD_GENERAL1_SMALL",
    );
    expect(computeOf(undefined, undefined)).toBe("?/?");
  });

  it("tells EC2 from MicroVM", () => {
    expect(isEc2("arm-small")).toBe(true);
    expect(isEc2("microvm-1gb")).toBe(false);
    expect(isMicroVm("microvm-1gb")).toBe(true);
    expect(isMicroVm("arm-small")).toBe(false);
  });
});

describe("median", () => {
  it("is the middle value, or the mean of the two middle ones", () => {
    expect(median([])).toBeUndefined();
    expect(median([5])).toBe(5);
    expect(median([30, 10, 20])).toBe(20);
    expect(median([40, 10, 30, 20])).toBe(25);
  });
});

describe("nextCompute", () => {
  it("goes up one size, then to arm-small", () => {
    expect(nextCompute("microvm-512mb")).toBe("microvm-1gb");
    expect(nextCompute("microvm-4gb")).toBe("microvm-8gb");
    expect(nextCompute("microvm-8gb")).toBe("arm-small");
  });
});
