import {
  AppConfigDataClient,
  BadRequestException,
  GetLatestConfigurationCommand,
  StartConfigurationSessionCommand,
} from "@aws-sdk/client-appconfigdata";
import { mockClient } from "aws-sdk-client-mock";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  APPLICATION_VARIABLE,
  CLIENT_CONFIG,
  ENVIRONMENT_VARIABLE,
  isEnabled,
  PROFILE_VARIABLE,
  resetFlags,
} from "./flags.ts";

const appconfig = mockClient(AppConfigDataClient);
const START = "2026-12-01T10:00:00.000Z";

/** A GetLatestConfiguration answer with this document (an empty body when undefined). */
function configuration(document: unknown, next: string, interval = 60) {
  const body =
    document === undefined ? new Uint8Array() : new TextEncoder().encode(JSON.stringify(document));
  return {
    Configuration: body as never,
    NextPollConfigurationToken: next,
    NextPollIntervalInSeconds: interval,
    ContentType: "application/json",
  };
}

const flagsOn = {
  "order-item-count": { enabled: true },
  "new-checkout": { enabled: false },
  "with-attributes": { enabled: true, limit: 3 },
  "not-an-object": true,
  "enabled-not-boolean": { enabled: "true" },
};

/** The commands sent to AppConfig, in order, with the token of each read. */
function calls(): string[] {
  return appconfig.calls().map((call) => {
    const input = call.args[0].input as { ConfigurationToken?: string };
    return input.ConfigurationToken === undefined ? "start" : `get ${input.ConfigurationToken}`;
  });
}

let warn: { mock: { calls: unknown[][] }; mockRestore: () => void };

beforeEach(() => {
  appconfig.reset();
  resetFlags();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(START));
  vi.stubEnv(APPLICATION_VARIABLE, "app-1");
  vi.stubEnv(ENVIRONMENT_VARIABLE, "env-1");
  vi.stubEnv(PROFILE_VARIABLE, "profile-1");
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  appconfig
    .on(StartConfigurationSessionCommand, {
      ApplicationIdentifier: "app-1",
      EnvironmentIdentifier: "env-1",
      ConfigurationProfileIdentifier: "profile-1",
    })
    .resolves({ InitialConfigurationToken: "token-0" });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  warn.mockRestore();
});

/** Moves the clock forward. */
function advance(seconds: number) {
  vi.setSystemTime(new Date(Date.now() + seconds * 1000));
}

/** Every warning logged so far, as one string. */
function warnings(): string {
  return warn.mock.calls.map((args: unknown[]) => args.join(" ")).join("\n");
}

describe("isEnabled", () => {
  it("starts a session, reads the flags, and is true only for enabled: true", async () => {
    appconfig.on(GetLatestConfigurationCommand).resolves(configuration(flagsOn, "token-1"));
    expect(await isEnabled("order-item-count")).toBe(true);
    expect(await isEnabled("with-attributes")).toBe(true);
    expect(await isEnabled("new-checkout")).toBe(false);
    expect(await isEnabled("not-an-object")).toBe(false);
    expect(await isEnabled("enabled-not-boolean")).toBe(false);
    expect(await isEnabled("unknown-flag")).toBe(false);
    expect(calls()).toEqual(["start", "get token-0"]);
  });

  it("answers from memory until the poll interval has passed, then reads with the next token", async () => {
    appconfig
      .on(GetLatestConfigurationCommand, { ConfigurationToken: "token-0" })
      .resolves(configuration(flagsOn, "token-1", 45))
      .on(GetLatestConfigurationCommand, { ConfigurationToken: "token-1" })
      .resolves(configuration({ "order-item-count": { enabled: false } }, "token-2", 45));

    expect(await isEnabled("order-item-count")).toBe(true);
    advance(44);
    expect(await isEnabled("order-item-count")).toBe(true);
    expect(calls()).toEqual(["start", "get token-0"]);

    advance(1);
    expect(await isEnabled("order-item-count")).toBe(false);
    // Same session: no second StartConfigurationSession.
    expect(calls()).toEqual(["start", "get token-0", "get token-1"]);
  });

  it("keeps the flags when AppConfig answers with an empty body (unchanged)", async () => {
    appconfig
      .on(GetLatestConfigurationCommand, { ConfigurationToken: "token-0" })
      .resolves(configuration(flagsOn, "token-1"))
      .on(GetLatestConfigurationCommand, { ConfigurationToken: "token-1" })
      .resolves(configuration(undefined, "token-2"));
    expect(await isEnabled("order-item-count")).toBe(true);
    advance(60);
    expect(await isEnabled("order-item-count")).toBe(true);
    expect(calls()).toEqual(["start", "get token-0", "get token-1"]);
  });

  it("shares one refresh between concurrent calls", async () => {
    appconfig.on(GetLatestConfigurationCommand).resolves(configuration(flagsOn, "token-1"));
    const answers = await Promise.all([isEnabled("order-item-count"), isEnabled("new-checkout")]);
    expect(answers).toEqual([true, false]);
    expect(calls()).toEqual(["start", "get token-0"]);
  });

  it("returns false and warns, without the token or the IDs, when AppConfig fails before any read", async () => {
    appconfig.on(GetLatestConfigurationCommand).rejects(
      new BadRequestException({
        message: "Token token-0 for app-1 has expired",
        $metadata: {},
      }),
    );
    expect(await isEnabled("order-item-count")).toBe(false);
    expect(warnings()).toContain(
      "Feature flag order-item-count: could not read AppConfig (AWS BadRequestException)",
    );
    for (const secret of ["token-0", "app-1", "env-1", "profile-1"]) {
      expect(warnings()).not.toContain(secret);
    }
    // The token came from a session started in this call: no second session.
    expect(calls()).toEqual(["start", "get token-0"]);
  });

  it("returns the last known value when AppConfig fails later", async () => {
    appconfig
      .on(GetLatestConfigurationCommand, { ConfigurationToken: "token-0" })
      .resolves(configuration(flagsOn, "token-1"))
      .on(GetLatestConfigurationCommand, { ConfigurationToken: "token-1" })
      .rejects(new Error("network down"));
    expect(await isEnabled("order-item-count")).toBe(true);
    advance(60);
    expect(await isEnabled("order-item-count")).toBe(true);
    expect(await isEnabled("new-checkout")).toBe(false);
    expect(warnings()).toContain("(Error)");
    expect(warnings()).not.toContain("network down");
  });

  it("waits 30 seconds after an error, then starts a new session", async () => {
    appconfig
      .on(GetLatestConfigurationCommand, { ConfigurationToken: "token-0" })
      .rejectsOnce(new Error("throttled"))
      .resolves(configuration(flagsOn, "token-1"));
    expect(await isEnabled("order-item-count")).toBe(false);
    advance(29);
    expect(await isEnabled("order-item-count")).toBe(false);
    expect(calls()).toEqual(["start", "get token-0"]);

    advance(1);
    expect(await isEnabled("order-item-count")).toBe(true);
    expect(calls()).toEqual(["start", "get token-0", "start", "get token-0"]);
  });

  it("treats a document that is not a JSON object like an error", async () => {
    appconfig.on(GetLatestConfigurationCommand).resolves({
      ...configuration(undefined, "token-1"),
      Configuration: new TextEncoder().encode("[1]") as never,
    });
    expect(await isEnabled("order-item-count")).toBe(false);
    expect(warnings()).toContain("(TypeError)");

    resetFlags();
    appconfig.on(GetLatestConfigurationCommand).resolves({
      ...configuration(undefined, "token-1"),
      Configuration: new TextEncoder().encode("{ nope") as never,
    });
    expect(await isEnabled("order-item-count")).toBe(false);
    expect(warnings()).toContain("(SyntaxError)");
  });

  it("returns false and names the missing environment variable, never calling AppConfig", async () => {
    vi.stubEnv(PROFILE_VARIABLE, "");
    expect(await isEnabled("order-item-count")).toBe(false);
    expect(warnings()).toContain("MissingEnvironmentVariableError LAUNCHWAY_FLAGS_PROFILE");
    expect(calls()).toEqual([]);
  });

  it("starts a new session at once when AppConfig refuses an earlier token", async () => {
    appconfig
      .on(GetLatestConfigurationCommand, { ConfigurationToken: "token-0" })
      .resolvesOnce(configuration(flagsOn, "token-1"))
      .resolves(configuration({ "order-item-count": { enabled: false } }, "token-2"))
      .on(GetLatestConfigurationCommand, { ConfigurationToken: "token-1" })
      .rejects(new BadRequestException({ message: "Token token-1 has expired", $metadata: {} }));
    expect(await isEnabled("order-item-count")).toBe(true);
    advance(60);
    // Fresh, not the remembered value, and no warning: the new session answered.
    expect(await isEnabled("order-item-count")).toBe(false);
    expect(calls()).toEqual(["start", "get token-0", "get token-1", "start", "get token-0"]);
    expect(warnings()).toBe("");
    // The new session's token is used next, with no 30-second retry delay in between.
    advance(60);
    await isEnabled("order-item-count");
    expect(calls().at(-1)).toBe("get token-2");
  });

  it("starts only one new session for a refused token, then waits 30 seconds", async () => {
    appconfig
      .on(GetLatestConfigurationCommand, { ConfigurationToken: "token-0" })
      .resolvesOnce(configuration(flagsOn, "token-1"))
      .rejects(new Error("network down"))
      .on(GetLatestConfigurationCommand, { ConfigurationToken: "token-1" })
      .rejects(new BadRequestException({ message: "expired", $metadata: {} }));
    expect(await isEnabled("order-item-count")).toBe(true);
    advance(60);
    expect(await isEnabled("order-item-count")).toBe(true);
    expect(calls()).toEqual(["start", "get token-0", "get token-1", "start", "get token-0"]);
    expect(warnings()).toContain("(Error)");
    advance(29);
    expect(await isEnabled("order-item-count")).toBe(true);
    expect(calls()).toHaveLength(5);
  });

  it("starts no new session for a refused token with under 0.5 seconds of budget left", async () => {
    appconfig
      .on(GetLatestConfigurationCommand, { ConfigurationToken: "token-0" })
      .resolvesOnce(configuration(flagsOn, "token-1"))
      .on(GetLatestConfigurationCommand, { ConfigurationToken: "token-1" })
      .callsFake(() => {
        advance(2.1); // the read took 2.1 of the 2.5 seconds
        throw new BadRequestException({ message: "expired", $metadata: {} });
      });
    expect(await isEnabled("order-item-count")).toBe(true);
    advance(60);
    expect(await isEnabled("order-item-count")).toBe(true);
    expect(calls()).toEqual(["start", "get token-0", "get token-1"]);
    expect(warnings()).toContain("(AWS BadRequestException)");
  });

  it("keeps the 30-second delay for errors other than a refused token", async () => {
    const throttled = Object.assign(new Error("slow down"), {
      name: "ThrottlingException",
      $metadata: {},
    });
    appconfig
      .on(GetLatestConfigurationCommand, { ConfigurationToken: "token-0" })
      .resolvesOnce(configuration(flagsOn, "token-1"))
      .resolves(configuration({ "order-item-count": { enabled: false } }, "token-2"))
      .on(GetLatestConfigurationCommand, { ConfigurationToken: "token-1" })
      .rejects(throttled);
    expect(await isEnabled("order-item-count")).toBe(true);
    advance(60);
    expect(await isEnabled("order-item-count")).toBe(true);
    expect(warnings()).toContain("(AWS ThrottlingException)");
    // No new session yet.
    expect(calls()).toEqual(["start", "get token-0", "get token-1"]);
    advance(29);
    expect(await isEnabled("order-item-count")).toBe(true);
    expect(calls()).toHaveLength(3);
    advance(1);
    expect(await isEnabled("order-item-count")).toBe(false);
    expect(calls()).toEqual(["start", "get token-0", "get token-1", "start", "get token-0"]);
  });

  it("creates its client with short timeouts and two attempts", async () => {
    appconfig.on(GetLatestConfigurationCommand).resolves(configuration(flagsOn, "token-1"));
    await isEnabled("order-item-count");
    expect(CLIENT_CONFIG).toEqual({
      maxAttempts: 2,
      requestHandler: {
        connectionTimeout: 1000,
        requestTimeout: 2000,
        throwOnRequestTimeout: true,
      },
    });
    const client = appconfig.calls()[0]?.thisValue as AppConfigDataClient;
    expect(await client.config.maxAttempts()).toBe(2);
    // The handler built from CLIENT_CONFIG.requestHandler; a real slow server is in
    // flags.timeout.test.ts.
    const handler = client.config.requestHandler as unknown as {
      configProvider: Promise<Record<string, unknown>>;
    };
    expect(await handler.configProvider).toMatchObject(CLIENT_CONFIG.requestHandler);
  });
});
