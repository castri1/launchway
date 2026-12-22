import { platformParameters } from "@launchway/cdk-patterns";
import { describe, expect, it } from "vitest";
import { ACCOUNT_VARIABLE, accountsApp } from "./app.ts";
import { ALLOWED_ACTIONS } from "./change-sets.ts";
import { frontendParameters } from "./frontends.ts";
import { EXTRA_PLANS } from "./security/guardduty.ts";
import { COUNT_IN_STANDARD, RATE_LIMITS } from "./security/waf.ts";
import {
  allOff,
  devops,
  environments,
  resourcesOfType,
  synth,
  type Template,
  withDevops,
  withEnvironment,
} from "./test-helpers.ts";

const all = synth();
const config = { devops, environments };

// The account IDs and addresses come from the test config, which these stacks are built from.
const DEVOPS = devops.account;
const stagingConfig = environments.find((e) => e.name === "staging");
if (!stagingConfig) throw new Error("the test config has no staging environment");
const STAGING = stagingConfig.account;
const prodConfig = environments.find((e) => e.name === "prod");
if (!prodConfig) throw new Error("the test config has no prod environment");
const PROD = prodConfig.account;

function template(id: string): Template {
  const found = all.get(id)?.template;
  if (!found) throw new Error(`${id} was not synthesized; stacks: ${[...all.keys()].join(", ")}`);
  return found;
}

function one(t: Template, type: string): Record<string, unknown> {
  const found = resourcesOfType(t, type);
  expect(found, type).toHaveLength(1);
  return found[0]?.[1].Properties ?? {};
}

function parameters(t: Template): Record<string, unknown> {
  return Object.fromEntries(
    resourcesOfType(t, "AWS::SSM::Parameter").map(([, r]) => [
      r.Properties?.Name,
      r.Properties?.Value,
    ]),
  );
}

describe("the account setup app", () => {
  it("creates these stacks per account, devops first", () => {
    expect([...all.keys()].sort()).toEqual(
      accountsApp({ config })
        .stacks.map((stack) => stack.node.id)
        .sort(),
    );
    expect(accountsApp({ config }).stacks.map((stack) => stack.node.id)).toEqual([
      "platform-baseline-devops",
      "platform-alerts-devops",
      "platform-devops-devops",
      "platform-baseline-staging",
      "platform-alerts-staging",
      "platform-network-staging",
      "platform-events-staging",
      "platform-api-staging",
      "platform-frontends-staging",
      "platform-change-sets-staging",
      "platform-baseline-prod",
      "platform-alerts-prod",
      "platform-network-prod",
      "platform-events-prod",
      "platform-api-prod",
      "platform-frontends-prod",
      "platform-change-sets-prod",
    ]);
  });

  it("synthesizes one account with -c account=<name> or LAUNCHWAY_ACCOUNT", () => {
    expect([...synth({ only: "devops" }).keys()].sort()).toEqual([
      "platform-alerts-devops",
      "platform-baseline-devops",
      "platform-devops-devops",
    ]);
    const previous = process.env[ACCOUNT_VARIABLE];
    process.env[ACCOUNT_VARIABLE] = "prod";
    try {
      const { stacks } = accountsApp({ config });
      expect(stacks.map((s) => s.node.id).every((id) => id.endsWith("-prod"))).toBe(true);
    } finally {
      if (previous === undefined) delete process.env[ACCOUNT_VARIABLE];
      else process.env[ACCOUNT_VARIABLE] = previous;
    }
  });

  it("rejects an unknown account with the valid names", () => {
    expect(() => accountsApp({ config: { devops, environments }, only: "qa" })).toThrow(
      'Unknown account "qa" (from -c account=… or LAUNCHWAY_ACCOUNT). Valid names: devops, staging, prod.',
    );
  });

  it("rejects invalid settings before building anything", () => {
    expect(() =>
      accountsApp({
        config: { devops, environments: withEnvironment("staging", { alertEmail: "nobody" }) },
      }),
    ).toThrow(/alertEmail "nobody" is not an email address/);
  });

  it("names every stack platform-<part> in CloudFormation, with termination protection and tags", () => {
    const { app, stacks } = accountsApp({ config, only: "staging" });
    app.synth(); // tags are applied on synthesis
    for (const stack of stacks) {
      expect(stack.stackName).toMatch(/^platform-[a-z]+(-[a-z]+)*$/);
      expect(stack.terminationProtection).toBe(true);
      expect(stack.tags.tagValues()).toEqual({
        domain: "platform",
        environment: "staging",
        project: "accounts",
      });
    }
  });

  it("marks every template as checked by cdk-nag and the Launchway checks", () => {
    for (const [id, { template: t }] of all) {
      expect((t.Metadata as Record<string, unknown>)?.["Launchway::Checks"], id).toEqual([
        "AwsSolutions",
        "Launchway",
        "LaunchwaySuppressions",
      ]);
    }
  });

  it("creates no IAM user, access key or customer-managed KMS key anywhere", () => {
    for (const [id, { template: t }] of all) {
      for (const type of ["AWS::IAM::User", "AWS::IAM::AccessKey", "AWS::KMS::Key"]) {
        expect(resourcesOfType(t, type), `${id} ${type}`).toHaveLength(0);
      }
    }
  });

  it("publishes every parameter the patterns read, under their exact names", () => {
    const staging = Object.keys({
      ...parameters(template("platform-network-staging")),
      ...parameters(template("platform-events-staging")),
      ...parameters(template("platform-alerts-staging")),
    }).sort();
    expect(staging).toEqual(
      [
        platformParameters.vpcId,
        platformParameters.privateSubnetIds,
        platformParameters.availabilityZones,
        platformParameters.eventBusArn,
        platformParameters.alertsTopicArn,
      ].sort(),
    );
  });
});

describe("Baseline", () => {
  const t = template("platform-baseline-staging");

  it("blocks public S3 access account-wide and encrypts EBS by default, and never undoes either", () => {
    const s3 = one(t, "Custom::S3AccountPublicAccessBlock");
    expect(JSON.parse(s3.Create as string)).toMatchObject({
      service: "S3Control",
      action: "PutPublicAccessBlock",
      parameters: {
        AccountId: STAGING,
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          IgnorePublicAcls: true,
          BlockPublicPolicy: true,
          RestrictPublicBuckets: true,
        },
      },
    });
    const ebs = one(t, "Custom::EbsEncryptionByDefault");
    expect(JSON.parse(ebs.Create as string)).toMatchObject({
      service: "EC2",
      action: "EnableEbsEncryptionByDefault",
    });
    expect(s3.Delete).toBeUndefined();
    expect(ebs.Delete).toBeUndefined();
  });

  it("gives the custom resources only the two actions they call", () => {
    const actions = resourcesOfType(t, "AWS::IAM::Policy").flatMap(([, p]) =>
      (
        (p.Properties?.PolicyDocument ?? { Statement: [] }) as { Statement: { Action: string }[] }
      ).Statement.map((s) => s.Action),
    );
    expect(actions.sort()).toEqual([
      "ec2:EnableEbsEncryptionByDefault",
      "s3:PutAccountPublicAccessBlock",
    ]);
    const fn = one(t, "AWS::Lambda::Function");
    expect(fn.Architectures).toEqual(["arm64"]);
    expect(fn.Runtime).toBe("nodejs26.x");
  });

  it("blocks public snapshot sharing (kept on stack deletion) and analyzes external access", () => {
    expect(one(t, "AWS::EC2::SnapshotBlockPublicAccess").State).toBe("block-all-sharing");
    const [, snapshot] = resourcesOfType(t, "AWS::EC2::SnapshotBlockPublicAccess")[0] ?? [];
    expect((snapshot as { DeletionPolicy?: string }).DeletionPolicy).toBe("Retain");
    expect(one(t, "AWS::AccessAnalyzer::Analyzer").Type).toBe("ACCOUNT");
  });

  it("has one monthly cost budget with emails at 80% actual and 100% forecast", () => {
    const budget = one(t, "AWS::Budgets::Budget");
    expect(budget.Budget).toMatchObject({
      BudgetType: "COST",
      TimeUnit: "MONTHLY",
      BudgetLimit: { Amount: 50, Unit: "USD" },
    });
    expect(budget.NotificationsWithSubscribers).toEqual([
      expect.objectContaining({
        Notification: expect.objectContaining({ NotificationType: "ACTUAL", Threshold: 80 }),
        Subscribers: [{ SubscriptionType: "EMAIL", Address: stagingConfig.budget.email }],
      }),
      expect.objectContaining({
        Notification: expect.objectContaining({ NotificationType: "FORECASTED", Threshold: 100 }),
      }),
    ]);
  });
});

describe("Alerts", () => {
  it("is an SNS topic requiring TLS, emailing the alert address, open to this account's alarms", () => {
    const t = template("platform-alerts-devops");
    expect(one(t, "AWS::SNS::Subscription")).toMatchObject({
      Protocol: "email",
      Endpoint: devops.alertEmail,
    });
    const policy = JSON.stringify(one(t, "AWS::SNS::TopicPolicy"));
    expect(policy).toContain('"aws:SecureTransport":"false"');
    expect(policy).toContain('"Service":"cloudwatch.amazonaws.com"');
    expect(policy).toContain(`"aws:SourceAccount":"${DEVOPS}"`);
  });

  it("lets this account's EventBridge rules publish, for security findings", () => {
    const t = template("platform-alerts-staging");
    const statements = (
      one(t, "AWS::SNS::TopicPolicy").PolicyDocument as { Statement: Record<string, unknown>[] }
    ).Statement;
    const events = statements.find((s) => s.Sid === "EventBridgeRulesOfThisAccount");
    expect(events).toMatchObject({
      Effect: "Allow",
      Action: "sns:Publish",
      Principal: { Service: "events.amazonaws.com" },
      Condition: { StringEquals: { "aws:SourceAccount": STAGING } },
    });
    expect(JSON.stringify(events)).toContain(`:events:us-east-1:${STAGING}:rule/*`);
  });
});

describe("custom resource functions", () => {
  it("every Lambda function in every account, every module on, logs to a log group kept one month", () => {
    const everything = {
      ...allOff,
      cloudTrail: true,
      guardDuty: true,
      securityHub: true,
      inspector: true,
    };
    const templates = synth({
      environments: withEnvironment("staging", { security: { ...everything, waf: "standard" } }),
      devops: withDevops({ security: everything }),
    });
    let functions = 0;
    for (const [id, { template: t }] of templates) {
      for (const [name, fn] of resourcesOfType(t, "AWS::Lambda::Function")) {
        functions++;
        const ref = (fn.Properties?.LoggingConfig as { LogGroup?: { Ref?: string } } | undefined)
          ?.LogGroup?.Ref;
        expect(ref, `${id} ${name} has no LoggingConfig.LogGroup`).toBeDefined();
        const group = t.Resources[ref as string];
        expect(group?.Type, `${id} ${name}`).toBe("AWS::Logs::LogGroup");
        expect(group?.Properties?.RetentionInDays, `${id} ${name}`).toBe(30);
      }
    }
    // Baseline in 3 accounts, the network's default security group in 2, Inspector in 2.
    expect(functions).toBe(7);
  });
});

describe("Events", () => {
  it("is the platform bus keeping events for the included 24 hours, or what the config says", () => {
    expect(one(template("platform-events-staging"), "AWS::EventsV2::EventBus")).toMatchObject({
      Name: "platform",
      StorageConfiguration: { RetentionPeriodInDays: 1 },
    });
    const week = synth({
      only: "staging",
      environments: withEnvironment("staging", { events: { retentionDays: 7 } }),
    }).get("platform-events-staging")?.template as Template;
    expect(one(week, "AWS::EventsV2::EventBus").StorageConfiguration).toEqual({
      RetentionPeriodInDays: 7,
    });
  });
});

describe("Api", () => {
  it("sets the account's CloudWatch role, retained, and no custom domain without dnsDomain", () => {
    const t = template("platform-api-staging");
    expect(resourcesOfType(t, "AWS::ApiGateway::Account")).toHaveLength(1);
    const role = JSON.stringify(one(t, "AWS::IAM::Role"));
    expect(role).toContain("AmazonAPIGatewayPushToCloudWatchLogs");
    expect(resourcesOfType(t, "AWS::ApiGateway::DomainName")).toHaveLength(0);
    expect(resourcesOfType(t, "AWS::Route53::HostedZone")).toHaveLength(0);
  });

  it("with dnsDomain: api.<dnsDomain>, regional, TLS 1.2, DNS-validated in the existing zone", () => {
    const t = synth({
      only: "staging",
      environments: withEnvironment("staging", {
        dnsDomain: "staging.example.com",
        hostedZoneId: "Z0123456789ABCDEFGHIJ",
      }),
    }).get("platform-api-staging")?.template as Template;
    expect(one(t, "AWS::ApiGateway::DomainName")).toMatchObject({
      DomainName: "api.staging.example.com",
      EndpointConfiguration: { Types: ["REGIONAL"] },
      SecurityPolicy: "TLS_1_2",
    });
    expect(one(t, "AWS::CertificateManager::Certificate")).toMatchObject({
      DomainName: "api.staging.example.com",
      ValidationMethod: "DNS",
      DomainValidationOptions: [
        { DomainName: "api.staging.example.com", HostedZoneId: "Z0123456789ABCDEFGHIJ" },
      ],
    });
    expect(one(t, "AWS::Route53::RecordSet")).toMatchObject({
      Name: "api.staging.example.com.",
      Type: "A",
      HostedZoneId: "Z0123456789ABCDEFGHIJ",
    });
    expect(resourcesOfType(t, "AWS::Route53::HostedZone")).toHaveLength(0);
    expect(parameters(t)[platformParameters.apiDomainName]).toEqual({ Ref: "Domain66AC69E0" });
  });
});

describe("Frontends", () => {
  const t = template("platform-frontends-prod");

  it("is a private, SSE-S3, versioned bucket that keeps old versions 30 days, and is retained", () => {
    const [, bucket] = resourcesOfType(t, "AWS::S3::Bucket")[0] ?? [];
    expect((bucket as { DeletionPolicy?: string }).DeletionPolicy).toBe("Retain");
    expect(bucket?.Properties).toMatchObject({
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      BucketEncryption: {
        ServerSideEncryptionConfiguration: [
          { ServerSideEncryptionByDefault: { SSEAlgorithm: "AES256" } },
        ],
      },
      VersioningConfiguration: { Status: "Enabled" },
    });
    expect(JSON.stringify(bucket?.Properties?.LifecycleConfiguration)).toContain(
      '"NoncurrentDays":30',
    );
  });

  it("lets any CloudFront distribution of this account read it, and requires TLS", () => {
    const policy = JSON.stringify(one(t, "AWS::S3::BucketPolicy"));
    expect(policy).toContain('"Service":"cloudfront.amazonaws.com"');
    expect(policy).toContain(
      `"AWS:SourceArn":{"Fn::Join":["",["arn:",{"Ref":"AWS::Partition"},":cloudfront::${PROD}:distribution/*"]]}`,
    );
    expect(policy).toContain(`"AWS:SourceAccount":"${PROD}"`);
    expect(policy).toContain('"aws:SecureTransport":"false"');
    expect(Object.keys(parameters(t)).sort()).toEqual(
      [frontendParameters.bucketArn, frontendParameters.bucketName].sort(),
    );
  });
});

describe("Devops", () => {
  const t = template("platform-devops-devops");

  it("lets only the repository's main branch assume the GitHub Actions role", () => {
    expect(one(t, "AWS::IAM::OIDCProvider")).toMatchObject({
      Url: "https://token.actions.githubusercontent.com",
      ClientIdList: ["sts.amazonaws.com"],
    });
    const role = one(t, "AWS::IAM::Role");
    expect(role.AssumeRolePolicyDocument).toMatchObject({
      Statement: [
        {
          Action: "sts:AssumeRoleWithWebIdentity",
          Condition: {
            StringEquals: {
              "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
              // GitHub's immutable subject: the repository's tokens carry the numeric IDs.
              "token.actions.githubusercontent.com:sub":
                "repo:acme@1001/launchway@2002:ref:refs/heads/main",
            },
          },
        },
      ],
    });
  });

  it("lets the GitHub Actions role only start and follow this account's pipelines", () => {
    const role = one(t, "AWS::IAM::Role");
    expect(role.ManagedPolicyArns).toBeUndefined();
    expect(role.Policies).toBeUndefined();
    const policy = one(t, "AWS::IAM::Policy");
    expect(policy.PolicyDocument).toEqual({
      Version: "2012-10-17",
      Statement: [
        {
          Sid: "StartAndFollowPipelines",
          Effect: "Allow",
          Action: [
            "codepipeline:StartPipelineExecution",
            "codepipeline:GetPipelineExecution",
            "codepipeline:GetPipelineState",
            "codepipeline:ListPipelineExecutions",
            "codepipeline:ListActionExecutions",
          ],
          Resource: {
            "Fn::Join": [
              "",
              ["arn:", { Ref: "AWS::Partition" }, `:codepipeline:us-east-1:${DEVOPS}:*`],
            ],
          },
        },
      ],
    });
    const roleId = resourcesOfType(t, "AWS::IAM::Role")[0]?.[0];
    expect(policy.Roles).toEqual([{ Ref: roleId }]);
  });

  it("has a CodeConnections connection to GitHub, approved by hand after the deploy", () => {
    expect(one(t, "AWS::CodeConnections::Connection")).toMatchObject({
      ConnectionName: "platform-github",
      ProviderType: "GitHub",
    });
  });

  it("uses the configured repository, with the older subject when no IDs are set", () => {
    const other = synth({
      only: "devops",
      devops: withDevops({ github: { owner: "acme", repo: "platform" } }),
    }).get("platform-devops-devops")?.template as Template;
    expect(JSON.stringify(one(other, "AWS::IAM::Role"))).toContain(
      '"repo:acme/platform:ref:refs/heads/main"',
    );
  });

  it("uses the immutable subject when the IDs are set", () => {
    const other = synth({
      only: "devops",
      devops: withDevops({
        github: { owner: "acme", repo: "platform", ids: { owner: 7, repo: 42 } },
      }),
    }).get("platform-devops-devops")?.template as Template;
    expect(JSON.stringify(one(other, "AWS::IAM::Role"))).toContain(
      '"repo:acme@7/platform@42:ref:refs/heads/main"',
    );
  });
});

describe("ChangeSets", () => {
  const t = template("platform-change-sets-staging");
  const cfnExec = `arn:aws:iam::${STAGING}:role/cdk-hnb659fds-cfn-exec-role-${STAGING}-us-east-1`;
  const stacks = `arn:aws:cloudformation:us-east-1:${STAGING}:stack/*`;

  it("is in every environment account, not in devops", () => {
    expect([...all.keys()].filter((id) => id.startsWith("platform-change-sets-")).sort()).toEqual([
      "platform-change-sets-prod",
      "platform-change-sets-staging",
    ]);
  });

  it("is the role platform-change-sets, assumable only by devops' Prepare roles of this environment", () => {
    const role = one(t, "AWS::IAM::Role");
    expect(role.RoleName).toBe("platform-change-sets");
    expect(role.MaxSessionDuration).toBe(3600);
    expect(role.ManagedPolicyArns).toBeUndefined();
    expect(role.Policies).toBeUndefined();
    expect(role.AssumeRolePolicyDocument).toEqual({
      Version: "2012-10-17",
      Statement: [
        {
          Action: "sts:AssumeRole",
          Effect: "Allow",
          Principal: {
            AWS: { "Fn::Join": ["", ["arn:", { Ref: "AWS::Partition" }, `:iam::${DEVOPS}:root`]] },
          },
          Condition: {
            ArnLike: {
              "aws:PrincipalArn": `arn:aws:iam::${DEVOPS}:role/pipeline-prepare/staging/*`,
            },
          },
        },
      ],
    });
    // Prod's role trusts prod's Prepare roles, not staging's.
    const prod = one(template("platform-change-sets-prod"), "AWS::IAM::Role");
    expect(JSON.stringify(prod.AssumeRolePolicyDocument)).toContain("role/pipeline-prepare/prod/*");
    expect(JSON.stringify(prod.AssumeRolePolicyDocument)).not.toContain("staging");
  });

  it("may only create change sets with the CDK execution role, read them and stacks, and pass that role", () => {
    const policy = one(t, "AWS::IAM::Policy");
    expect(policy.PolicyDocument).toEqual({
      Version: "2012-10-17",
      Statement: [
        {
          Sid: "CreateLaunchwayChangeSets",
          Effect: "Allow",
          Action: "cloudformation:CreateChangeSet",
          Resource: stacks,
          Condition: {
            StringEquals: { "cloudformation:RoleArn": cfnExec },
          },
        },
        {
          Sid: "ReadLaunchwayChangeSets",
          Effect: "Allow",
          Action: "cloudformation:DescribeChangeSet",
          Resource: stacks,
        },
        {
          Sid: "ReadStacks",
          Effect: "Allow",
          Action: [
            "cloudformation:DescribeStacks",
            "cloudformation:DescribeStackEvents",
            "cloudformation:GetTemplate",
            "cloudformation:GetTemplateSummary",
            "cloudformation:ListChangeSets",
          ],
          Resource: stacks,
        },
        {
          Sid: "PassCdkExecutionRoleToCloudFormation",
          Effect: "Allow",
          Action: "iam:PassRole",
          Resource: cfnExec,
          Condition: { StringEquals: { "iam:PassedToService": "cloudformation.amazonaws.com" } },
        },
        {
          Sid: "ReadCdkBootstrapVersion",
          Effect: "Allow",
          Action: ["ssm:GetParameter", "ssm:GetParameters"],
          Resource: `arn:aws:ssm:us-east-1:${STAGING}:parameter/cdk-bootstrap/hnb659fds/version`,
        },
        {
          Sid: "ReadTemplatesFromCdkAssets",
          Effect: "Allow",
          Action: "s3:GetObject",
          Resource: `arn:aws:s3:::cdk-hnb659fds-assets-${STAGING}-us-east-1/*`,
        },
        {
          Sid: "DenyEverythingElse",
          Effect: "Deny",
          NotAction: [...ALLOWED_ACTIONS, "kms:Decrypt"],
          Resource: "*",
        },
        {
          Sid: "DecryptOnlyThroughS3",
          Effect: "Deny",
          Action: "kms:Decrypt",
          Resource: "*",
          Condition: { StringNotEquals: { "kms:ViaService": "s3.us-east-1.amazonaws.com" } },
        },
      ],
    });
  });

  it("denies every action it isn't allowed, so no policy attached later can grant one", () => {
    const statements = (
      one(t, "AWS::IAM::Policy").PolicyDocument as {
        Statement: {
          Effect: string;
          Action?: string | string[];
          NotAction?: string[];
          Condition?: unknown;
        }[];
      }
    ).Statement;
    const allowed = statements
      .filter((st) => st.Effect === "Allow")
      .flatMap((st) => (Array.isArray(st.Action) ? st.Action : [st.Action]));
    // The Deny's NotAction is exactly what is allowed, plus decrypting through S3 (denied
    // otherwise by the second Deny).
    const denyAll = statements.filter((st) => st.Effect === "Deny" && st.NotAction !== undefined);
    expect(denyAll).toHaveLength(1);
    expect([...(denyAll[0]?.NotAction ?? [])].sort()).toEqual([...allowed, "kms:Decrypt"].sort());
    expect([...ALLOWED_ACTIONS].sort()).toEqual([...allowed].sort());
    // Nothing that executes or deletes a change set, changes a stack or assumes a role is allowed,
    // so the NotAction Deny covers all of these.
    for (const action of [
      "cloudformation:ExecuteChangeSet",
      "cloudformation:DeleteChangeSet",
      "cloudformation:CreateStack",
      "cloudformation:UpdateStack",
      "cloudformation:DeleteStack",
      "cloudformation:UpdateTerminationProtection",
      "cloudformation:SetStackPolicy",
      "cloudformation:ContinueUpdateRollback",
      "cloudformation:CancelUpdateStack",
      "cloudformation:RollbackStack",
      "cloudformation:ExecuteStackRefactor",
      "sts:AssumeRole",
    ]) {
      expect(denyAll[0]?.NotAction).not.toContain(action);
    }
    expect(
      allowed.filter((a) =>
        /^s3:(Put|Delete)|^ssm:Put|^cloudformation:(Execute|Update|Delete)|^sts:/.test(a ?? ""),
      ),
    ).toEqual([]);
  });

  it("passes cdk-nag with only the two documented wildcard findings accepted", () => {
    // `all` was synthesized with cdk-nag, which fails on any finding not accepted with suppress().
    const { app, stacks: built } = accountsApp({ config, only: "staging" });
    app.synth();
    const changeSets = built.find((st) => st.node.id === "platform-change-sets-staging");
    const accepted = (changeSets?.node.findAll() ?? []).flatMap((node) =>
      node.node.metadata
        .filter((m) => m.type === "aws:cdk:acknowledged-rules")
        .flatMap((m) => Object.keys(m.data as Record<string, string>)),
    );
    expect(accepted.sort()).toEqual(
      [
        `Annotation::AwsSolutions-IAM5[Resource::${stacks}]`,
        `Annotation::AwsSolutions-IAM5[Resource::arn:aws:s3:::cdk-hnb659fds-assets-${STAGING}-us-east-1/*]`,
      ].sort(),
    );
  });
});

describe("security module stacks", () => {
  const on = synth({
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
  const get = (part: string) => on.get(`platform-${part}-staging`)?.template as Template;

  it("waf: a REGIONAL web ACL with the managed groups, a rate limit, blocked-request logs and its parameter", () => {
    const t = get("waf");
    const acl = one(t, "AWS::WAFv2::WebACL");
    expect(acl.Scope).toBe("REGIONAL");
    const rules = acl.Rules as { Name: string; Statement: Record<string, { Limit?: number }> }[];
    expect(rules.map((r) => r.Name)).toEqual([
      "AWSManagedRulesCommonRuleSet",
      "AWSManagedRulesKnownBadInputsRuleSet",
      "AWSManagedRulesAmazonIpReputationList",
      "RateLimitPerIp",
    ]);
    expect(rules[3]?.Statement.RateBasedStatement?.Limit).toBe(RATE_LIMITS.strict);
    expect(one(t, "AWS::Logs::LogGroup").LogGroupName).toMatch(/^aws-waf-logs-/);
    expect(JSON.stringify(one(t, "AWS::WAFv2::LoggingConfiguration"))).toContain(
      '"Action":"BLOCK"',
    );
    expect(Object.keys(parameters(t))).toEqual([platformParameters.wafApiAclArn]);
  });

  it("waf: in standard, the common rules' body size and user agent rules only count", () => {
    const standard = synth({
      only: "staging",
      environments: withEnvironment("staging", { security: { ...allOff, waf: "standard" } }),
    }).get("platform-waf-staging")?.template as Template;
    type Rule = {
      Name: string;
      Statement: { ManagedRuleGroupStatement?: { RuleActionOverrides?: unknown } };
    };
    const overrides = (t: Template) =>
      Object.fromEntries(
        (one(t, "AWS::WAFv2::WebACL").Rules as Rule[]).map((r) => [
          r.Name,
          r.Statement.ManagedRuleGroupStatement?.RuleActionOverrides,
        ]),
      );
    expect(COUNT_IN_STANDARD).toEqual(["SizeRestrictions_BODY", "NoUserAgent_HEADER"]);
    expect(overrides(standard)).toEqual({
      AWSManagedRulesCommonRuleSet: [
        { Name: "SizeRestrictions_BODY", ActionToUse: { Count: {} } },
        { Name: "NoUserAgent_HEADER", ActionToUse: { Count: {} } },
      ],
      AWSManagedRulesKnownBadInputsRuleSet: undefined,
      AWSManagedRulesAmazonIpReputationList: undefined,
      RateLimitPerIp: undefined,
    });
    // strict blocks with every rule of every group.
    expect(Object.values(overrides(get("waf")))).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("cloudTrail: multi-region, validated, management events, into a bucket that denies deletes", () => {
    const t = get("cloudtrail");
    expect(one(t, "AWS::CloudTrail::Trail")).toMatchObject({
      IsMultiRegionTrail: true,
      EnableLogFileValidation: true,
      IncludeGlobalServiceEvents: true,
    });
    const policy = JSON.stringify(one(t, "AWS::S3::BucketPolicy"));
    expect(policy).toContain('"Sid":"DenyDeletingTrailLogs"');
    expect(policy).toContain('"s3:DeleteObject"');
  });

  it("cloudTrail: only this trail may check and write the bucket (aws:SourceArn)", () => {
    const t = get("cloudtrail");
    const [[policyId]] = resourcesOfType(t, "AWS::S3::BucketPolicy") as [[string, unknown]];
    const statements = (
      one(t, "AWS::S3::BucketPolicy").PolicyDocument as { Statement: Record<string, unknown>[] }
    ).Statement;
    const fromCloudTrail = statements.filter(
      (s) => (s.Principal as { Service?: string }).Service === "cloudtrail.amazonaws.com",
    );
    expect(fromCloudTrail.map((s) => s.Action)).toEqual(["s3:GetBucketAcl", "s3:PutObject"]);
    const trailArn = {
      "Fn::Join": [
        "",
        ["arn:", { Ref: "AWS::Partition" }, `:cloudtrail:us-east-1:${STAGING}:trail/platform`],
      ],
    };
    for (const statement of fromCloudTrail) {
      expect(statement.Effect).toBe("Allow");
      expect(statement.Condition).toMatchObject({ StringEquals: { "aws:SourceArn": trailArn } });
    }
    expect(fromCloudTrail[1]?.Condition).toMatchObject({
      StringEquals: { "s3:x-amz-acl": "bucket-owner-full-control" },
    });
    // CloudTrail checks the policy when the trail is created.
    const [trail] = Object.values(t.Resources).filter((r) => r.Type === "AWS::CloudTrail::Trail");
    expect((trail as { DependsOn?: string[] }).DependsOn).toContain(policyId);
  });

  it("guardDuty: an enabled detector with every paid plan off", () => {
    const detector = one(get("guardduty"), "AWS::GuardDuty::Detector");
    expect(detector.Enable).toBe(true);
    // Every name in the GuardDuty API reference (DetectorFeatureConfiguration) except
    // EKS_RUNTIME_MONITORING, which the API rejects together with RUNTIME_MONITORING.
    expect(detector.Features).toEqual([
      { Name: "S3_DATA_EVENTS", Status: "DISABLED" },
      { Name: "EKS_AUDIT_LOGS", Status: "DISABLED" },
      { Name: "EBS_MALWARE_PROTECTION", Status: "DISABLED" },
      { Name: "RDS_LOGIN_EVENTS", Status: "DISABLED" },
      { Name: "LAMBDA_NETWORK_LOGS", Status: "DISABLED" },
      { Name: "RUNTIME_MONITORING", Status: "DISABLED" },
      { Name: "AI_PROTECTION", Status: "DISABLED" },
      { Name: "AI_ANALYST", Status: "DISABLED" },
    ]);
    expect(EXTRA_PLANS).not.toContain("EKS_RUNTIME_MONITORING");
  });

  const alertsTopicRef = (t: Template) => {
    const params = t.Parameters as Record<string, { Default?: string }>;
    const ref = Object.entries(params).find(
      ([, p]) => p.Default === platformParameters.alertsTopicArn,
    )?.[0];
    expect(ref).toBeDefined();
    return { Ref: ref };
  };

  it("guardDuty, securityHub, inspector: HIGH and CRITICAL findings go to the alerts topic", () => {
    const patterns: Record<string, unknown> = {
      guardduty: {
        source: ["aws.guardduty"],
        "detail-type": ["GuardDuty Finding"],
        detail: { severity: [{ numeric: [">=", 7] }] },
      },
      securityhub: {
        source: ["aws.securityhub"],
        "detail-type": ["Security Hub Findings - Imported"],
        detail: {
          findings: {
            ProductArn: [
              {
                "Fn::Join": [
                  "",
                  [
                    "arn:",
                    { Ref: "AWS::Partition" },
                    ":securityhub:us-east-1::product/aws/securityhub",
                  ],
                ],
              },
            ],
            Severity: { Label: ["HIGH", "CRITICAL"] },
            Compliance: { Status: ["FAILED"] },
            RecordState: ["ACTIVE"],
            Workflow: { Status: ["NEW"] },
          },
        },
      },
      inspector: {
        source: ["aws.inspector2"],
        "detail-type": ["Inspector2 Finding"],
        detail: { severity: ["HIGH", "CRITICAL"], status: ["ACTIVE"] },
      },
    };
    for (const [part, pattern] of Object.entries(patterns)) {
      const t = get(part);
      const rule = one(t, "AWS::Events::Rule");
      // No EventBusName: the default bus, where AWS services publish.
      expect(rule.EventBusName, part).toBeUndefined();
      expect(rule.State, part).toBe("ENABLED");
      expect(rule.EventPattern, part).toEqual(pattern);
      expect(rule.Targets, part).toEqual([{ Arn: alertsTopicRef(t), Id: "Target0" }]);
    }
    expect(resourcesOfType(get("cloudtrail"), "AWS::Events::Rule")).toHaveLength(0);
    expect(resourcesOfType(get("waf"), "AWS::Events::Rule")).toHaveLength(0);
  });

  it("securityHub: the hub, the FSBP standard, and AWS Config recording only listed types", () => {
    const t = get("securityhub");
    expect(one(t, "AWS::SecurityHub::Hub").EnableDefaultStandards).toBe(false);
    expect(JSON.stringify(one(t, "AWS::SecurityHub::Standard"))).toContain(
      "standards/aws-foundational-security-best-practices/v/1.0.0",
    );
    expect(one(t, "AWS::Config::ConfigurationRecorder").RecordingGroup).toMatchObject({
      AllSupported: false,
      RecordingStrategy: { UseOnly: "INCLUSION_BY_RESOURCE_TYPES" },
    });
  });

  it("inspector: enables Lambda scanning on create and disables it on delete", () => {
    const t = get("inspector");
    const enablement = one(t, "Custom::InspectorEnablement");
    expect(JSON.parse(enablement.Create as string)).toMatchObject({
      service: "Inspector2",
      action: "Enable",
      parameters: { resourceTypes: ["LAMBDA"] },
    });
    expect(JSON.parse(enablement.Delete as string)).toMatchObject({
      service: "Inspector2",
      action: "Disable",
    });
  });
});
