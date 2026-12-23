import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { synth, threeEnvironments } from "./test-helpers.ts";

/**
 * The pipelines of the configs repositories created by 0.1.0 and 0.2.0 have (without
 * `production`), and of the same list with production marked as new repositories write it.
 * Their templates must stay byte for byte what they were, so updating Launchway changes no
 * existing pipeline. The snapshot holds the SHA-256 of each case's templates (about 120 KB of
 * JSON each), computed with 0.2.0's code (origin/main before production was added, where
 * `production` is an unknown field and changes nothing). Only an intended change to every pipeline, or a new aws-cdk-lib, may update it (`vitest run -u`);
 * to see what changed, print `JSON.stringify(templates)` before and after the change and diff them.
 */
describe("pipelines of a linear environment list", () => {
  const [dev, staging, prod] = threeEnvironments as [
    (typeof threeEnvironments)[0],
    (typeof threeEnvironments)[0],
    (typeof threeEnvironments)[0],
  ];
  const cases = {
    // prod is marked production here (test-helpers.ts); 0.2.0 ignored the field, so its hash is
    // that of the same list unmarked.
    "dev, staging (approvalBefore), prod": threeEnvironments,
    "staging, prod": [
      { ...staging, approvalBefore: undefined, name: "staging" },
      { ...prod, name: "prod" },
    ],
    // As repositories created by 0.1.0 and 0.2.0 have it: approvalBefore on prod, and the
    // account setup version set once deployed.
    "0.1.0 shape: staging, prod with approvalBefore": [
      { ...staging, approvalBefore: undefined },
      { ...prod, approvalBefore: true, accountSetupVersion: 1 },
    ],
    // What new repositories write: production and approvalBefore on prod.
    "staging, prod marked production": [
      { ...staging, approvalBefore: undefined },
      { ...prod, production: true as const, approvalBefore: true },
    ],
    "a single environment": [prod],
    "dev, prod without the change-set role": [dev, { ...prod, accountSetupVersion: undefined }],
    "approvalBefore without the change-set role first": [
      { ...staging, accountSetupVersion: undefined },
      prod,
    ],
    "dev, staging, prod still a placeholder": [dev, staging, { ...prod, account: "333333333333" }],
  };

  it("synthesizes exactly the templates 0.2.0 did", () => {
    const hashes: Record<string, string> = {};
    for (const [name, environments] of Object.entries(cases)) {
      const { templates } = synth({ environments, warn: () => {} });
      const json = JSON.stringify(Object.fromEntries(templates));
      hashes[name] = createHash("sha256").update(json).digest("hex");
    }
    expect(hashes).toMatchInlineSnapshot(`
      {
        "0.1.0 shape: staging, prod with approvalBefore": "2ce93b7c14c60b8e0a0c3d1788e7b035885486b841f7258a32ecdec5aecf8151",
        "a single environment": "a7b5136a7ce623a6283f4a47f6992f2c88289d737590db4b6d23a56266deb96e",
        "approvalBefore without the change-set role first": "ced9486608876cd136abbfbcd9d60e1b9312c7053f251ddf182a1adf6b8d52f4",
        "dev, prod without the change-set role": "1ede3d3777418d2727ff1f30f983698dec27430efa05b3286aef32090940a85e",
        "dev, staging (approvalBefore), prod": "e753ec0c368224a9ba5d287f5bec112eacb3444d19720c6c97dae4216d8a44c4",
        "dev, staging, prod still a placeholder": "346ab62ccbb43b43f24e68646582ae4a61d7b28cf7d0b64ef3351d41c5aeb8f9",
        "staging, prod": "2ce93b7c14c60b8e0a0c3d1788e7b035885486b841f7258a32ecdec5aecf8151",
        "staging, prod marked production": "2ce93b7c14c60b8e0a0c3d1788e7b035885486b841f7258a32ecdec5aecf8151",
      }
    `);
  });
});
