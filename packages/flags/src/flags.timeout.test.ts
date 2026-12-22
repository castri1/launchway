// isEnabled against a local server that accepts requests and never answers: the real client,
// with no AWS call, shows that a slow AppConfig costs the caller at most the refresh budget, not
// the Lambda timeout. Separate from flags.test.ts, which mocks every AppConfigDataClient.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  APPLICATION_VARIABLE,
  ENVIRONMENT_VARIABLE,
  isEnabled,
  PROFILE_VARIABLE,
  resetFlags,
} from "./flags.ts";

let server: Server;
let requests = 0;
let warn: { mock: { calls: unknown[][] }; mockRestore: () => void };

beforeEach(async () => {
  requests = 0;
  server = createServer(() => {
    requests += 1; // never answers
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  resetFlags();
  vi.stubEnv("AWS_ENDPOINT_URL_APPCONFIGDATA", `http://127.0.0.1:${port}`);
  vi.stubEnv("AWS_REGION", "us-east-1");
  // Placeholder credentials and no shared files, so nothing on this machine is read.
  vi.stubEnv("AWS_ACCESS_KEY_ID", "placeholder");
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "placeholder");
  vi.stubEnv("AWS_CONFIG_FILE", "/nonexistent/launchway-flags-test-config");
  vi.stubEnv("AWS_SHARED_CREDENTIALS_FILE", "/nonexistent/launchway-flags-test-credentials");
  vi.stubEnv(APPLICATION_VARIABLE, "app-1");
  vi.stubEnv(ENVIRONMENT_VARIABLE, "env-1");
  vi.stubEnv(PROFILE_VARIABLE, "profile-1");
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(async () => {
  resetFlags();
  vi.unstubAllEnvs();
  warn.mockRestore();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

it("gives up on a server that never answers within the 2.5-second refresh budget", async () => {
  const started = performance.now();
  expect(await isEnabled("order-item-count")).toBe(false);
  const seconds = (performance.now() - started) / 1000;
  // The first attempt times out after 2 seconds; the budget ends the retry.
  expect(requests).toBeGreaterThanOrEqual(1);
  expect(requests).toBeLessThanOrEqual(2);
  expect(seconds).toBeGreaterThanOrEqual(2.4);
  expect(seconds).toBeLessThan(3);
  expect(warn.mock.calls.join("\n")).toContain("(RefreshBudgetExceededError)");
}, 15_000);
