import type { SecuritySwitches } from "@launchway/config";
import { describe, expect, it } from "vitest";
import {
  allOff,
  devops,
  environments,
  type Synthesized,
  synth,
  withDevops,
  withEnvironment,
} from "./test-helpers.ts";

/**
 * Phase 3's done criterion (docs/history.md): turning an optional security module on and
 * off changes only its own stack. Every other stack's template must stay byte-identical, so a
 * module switch never touches the VPC, the bus or anything else.
 */
const MODULES: { switch: Partial<SecuritySwitches>; part: string; devops: boolean }[] = [
  { switch: { waf: "standard" }, part: "waf", devops: false },
  { switch: { waf: "strict" }, part: "waf", devops: false },
  { switch: { cloudTrail: true }, part: "cloudtrail", devops: true },
  { switch: { guardDuty: true }, part: "guardduty", devops: true },
  { switch: { securityHub: true }, part: "securityhub", devops: true },
  { switch: { inspector: true }, part: "inspector", devops: true },
];

function expectOnlyChanged(
  off: Map<string, Synthesized>,
  on: Map<string, Synthesized>,
  moduleStack: string,
): void {
  expect(off.has(moduleStack)).toBe(false);
  expect(on.has(moduleStack)).toBe(true);
  expect([...on.keys()].filter((id) => id !== moduleStack).sort()).toEqual([...off.keys()].sort());
  for (const [id, synthesized] of off) {
    expect(on.get(id)?.text, `${id} changed when ${moduleStack} was switched on`).toBe(
      synthesized.text,
    );
  }
}

describe("security modules", () => {
  it("are all off in the test config, so no module stack is created", () => {
    for (const settings of [devops.security, ...environments.map((e) => e.security)]) {
      expect(settings).toEqual(allOff);
    }
    const ids = [...synth().keys()];
    expect(
      ids.filter((id) => /^platform-(waf|cloudtrail|guardduty|securityhub|inspector)-/.test(id)),
    ).toEqual([]);
  });

  describe("in an environment (staging), each switch changes only its own stack", () => {
    const off = synth({ only: "staging" });
    for (const module of MODULES) {
      it(`${JSON.stringify(module.switch)} adds platform-${module.part}-staging and nothing else`, () => {
        const on = synth({
          only: "staging",
          environments: withEnvironment("staging", { security: { ...allOff, ...module.switch } }),
        });
        expectOnlyChanged(off, on, `platform-${module.part}-staging`);
      });
    }

    it("switching waf from standard to strict changes only the waf stack", () => {
      const standard = synth({
        only: "staging",
        environments: withEnvironment("staging", { security: { ...allOff, waf: "standard" } }),
      });
      const strict = synth({
        only: "staging",
        environments: withEnvironment("staging", { security: { ...allOff, waf: "strict" } }),
      });
      for (const [id, synthesized] of standard) {
        if (id === "platform-waf-staging") {
          expect(strict.get(id)?.text).not.toBe(synthesized.text);
        } else {
          expect(strict.get(id)?.text, id).toBe(synthesized.text);
        }
      }
    });

    it("every module on at once still changes no core stack, and passes cdk-nag", () => {
      const allOn = synth({
        only: "staging",
        environments: withEnvironment("staging", {
          security: {
            ...allOff,
            waf: "strict",
            cloudTrail: true,
            guardDuty: true,
            securityHub: true,
            inspector: true,
          },
        }),
      });
      for (const [id, synthesized] of off) expect(allOn.get(id)?.text, id).toBe(synthesized.text);
      expect(allOn.size).toBe(off.size + 5);
    });
  });

  describe("in devops, each switch changes only its own stack", () => {
    const off = synth({ only: "devops" });
    for (const module of MODULES.filter((m) => m.devops)) {
      it(`${JSON.stringify(module.switch)} adds platform-${module.part}-devops and nothing else`, () => {
        const on = synth({
          only: "devops",
          devops: withDevops({ security: { ...allOff, ...module.switch } }),
        });
        expectOnlyChanged(off, on, `platform-${module.part}-devops`);
      });
    }
  });

  it("switching a module in one account leaves the other accounts' stacks unchanged", () => {
    const before = synth();
    const after = synth({
      environments: withEnvironment("prod", { security: { ...allOff, guardDuty: true } }),
    });
    expectOnlyChanged(before, after, "platform-guardduty-prod");
  });

  it("refuses orgPolicies, which belongs to the Organizations management account", () => {
    expect(() =>
      synth({
        only: "staging",
        environments: withEnvironment("staging", { security: { ...allOff, orgPolicies: true } }),
      }),
    ).toThrow(/organization policies live in the AWS Organizations management account/);
  });
});
