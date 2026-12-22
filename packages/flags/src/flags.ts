// Reads feature flags from an AWS AppConfig feature-flags profile through the AppConfig Data API.
//
// The state lives in module scope, so it survives warm Lambda invocations: AppConfig is called
// at most once per poll interval, and a failing AppConfig is retried at most every 30 seconds.
// Reading a flag never throws: on any error it logs a warning and answers with the last known
// value, or false. Short timeouts and a 2.5-second budget per refresh keep a slow AppConfig from
// holding up the request that asks.
// The Python twin is launchway_flags (libs/py/flags) and behaves the same.
import {
  AppConfigDataClient,
  type AppConfigDataClientConfig,
  GetLatestConfigurationCommand,
  StartConfigurationSessionCommand,
} from "@aws-sdk/client-appconfigdata";

/** The environment variables `DomainFlags.fromDomain(…).grantRead(fn)` sets: AppConfig IDs. */
export const APPLICATION_VARIABLE = "LAUNCHWAY_FLAGS_APPLICATION";
export const ENVIRONMENT_VARIABLE = "LAUNCHWAY_FLAGS_ENVIRONMENT";
export const PROFILE_VARIABLE = "LAUNCHWAY_FLAGS_PROFILE";

/** After an error, AppConfig is not called again for this long. */
export const RETRY_DELAY_SECONDS = 30;
/**
 * Everything one refresh does (every attempt, retry pause and new session) fits in this time;
 * then the refresh gives up and the caller gets the last known value. An API handler's own
 * timeout is longer, so a slow AppConfig never makes the request time out.
 */
export const REFRESH_BUDGET_MS = 2_500;
/** A new session is not started for a refused token with less time than this left. */
const MINIMUM_CALL_MS = 500;
/** AppConfig's default poll interval, used only if a response has none. */
const DEFAULT_POLL_INTERVAL_SECONDS = 60;

/**
 * The AppConfig Data client's settings: at most 1 second to connect and 2 seconds per request,
 * and 2 attempts in all (one retry). The SDK's defaults have no timeout, so a slow (not failing)
 * AppConfig would hold the caller until the Lambda function or API Gateway timed out.
 * `throwOnRequestTimeout` is needed: without it, an exceeded `requestTimeout` only logs.
 */
export const CLIENT_CONFIG = {
  maxAttempts: 2,
  requestHandler: {
    connectionTimeout: 1_000,
    requestTimeout: 2_000,
    throwOnRequestTimeout: true,
  },
} as const satisfies AppConfigDataClientConfig;

class RefreshBudgetExceededError extends Error {
  constructor() {
    super(`AppConfig did not answer within ${REFRESH_BUDGET_MS} ms`);
    this.name = "RefreshBudgetExceededError";
  }
}

class MissingEnvironmentVariableError extends Error {
  readonly variable: string;
  constructor(variable: string) {
    super(variable);
    this.name = "MissingEnvironmentVariableError";
    this.variable = variable;
  }
}

interface State {
  client?: AppConfigDataClient;
  /** NextPollConfigurationToken of the last call; undefined means start a new session. */
  token?: string;
  /** Milliseconds (Date.now()) before which AppConfig is not called. */
  nextPollAt?: number;
  flags?: Map<string, boolean>;
  /** The refresh in progress, shared by concurrent calls. */
  refreshing?: Promise<void>;
}

let state: State = {};

/**
 * Whether the feature flag `name` is on in this environment. Never throws: on error it logs a
 * warning and returns the flag's last known value, or false. An unknown flag is off.
 */
export async function isEnabled(name: string): Promise<boolean> {
  const now = Date.now();
  if (state.nextPollAt === undefined || now >= state.nextPollAt) {
    state.refreshing ??= refresh(name, now).finally(() => {
      state.refreshing = undefined;
    });
    await state.refreshing;
  }
  return state.flags?.get(name) ?? false;
}

/** Forgets the session, the flags and the client (for tests). */
export function resetFlags(): void {
  state = {};
}

async function refresh(name: string, now: number): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new RefreshBudgetExceededError()),
    REFRESH_BUDGET_MS,
  );
  try {
    // The abort signal cancels the request in flight; the race also ends a retry pause.
    const result = await Promise.race([
      readConfiguration(controller.signal),
      budgetExceeded(controller.signal),
    ]);
    state.token = result.token;
    state.nextPollAt = now + result.intervalSeconds * 1000;
    if (result.flags !== undefined) {
      state.flags = result.flags;
    } else {
      // Empty means unchanged since the last call; with nothing loaded yet, no flags.
      state.flags ??= new Map();
    }
  } catch (error) {
    // The error's type and code only, never its message: it may hold tokens or identifiers.
    console.warn(
      JSON.stringify({
        message: `Feature flag ${name}: could not read AppConfig (${describe(error)}); using the last known value`,
      }),
    );
    state.token = undefined;
    state.nextPollAt = now + RETRY_DELAY_SECONDS * 1000;
  } finally {
    clearTimeout(timer);
    controller.abort(); // a late answer to a lost race is not used
  }
}

interface PollResult {
  token: string | undefined;
  intervalSeconds: number;
  /** undefined: unchanged since the last call. */
  flags: Map<string, boolean> | undefined;
}

/** Reads the configuration, starting a new session once if AppConfig refuses an earlier token. */
async function readConfiguration(signal: AbortSignal): Promise<PollResult> {
  const started = Date.now();
  const token = state.token;
  try {
    return await poll(token, signal);
  } catch (error) {
    // A token from an earlier call can expire or be refused (BadRequestException): start a
    // new session once, now, rather than answering from memory for the next 30 seconds.
    const left = REFRESH_BUDGET_MS - (Date.now() - started);
    if (token === undefined || !isTokenProblem(error) || left < MINIMUM_CALL_MS) throw error;
    return await poll(undefined, signal);
  }
}

/** Rejects when the refresh's time budget runs out. */
function budgetExceeded(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

/** Starts a session if `token` is undefined, then reads the configuration. Changes no state. */
async function poll(token: string | undefined, signal: AbortSignal): Promise<PollResult> {
  state.client ??= new AppConfigDataClient(CLIENT_CONFIG);
  const client = state.client;
  let current = token;
  if (current === undefined) {
    const session = await client.send(
      new StartConfigurationSessionCommand({
        ApplicationIdentifier: variable(APPLICATION_VARIABLE),
        EnvironmentIdentifier: variable(ENVIRONMENT_VARIABLE),
        ConfigurationProfileIdentifier: variable(PROFILE_VARIABLE),
      }),
      { abortSignal: signal },
    );
    current = session.InitialConfigurationToken;
  }
  const response = await client.send(
    new GetLatestConfigurationCommand({ ConfigurationToken: current }),
    { abortSignal: signal },
  );
  const body = response.Configuration ?? new Uint8Array();
  return {
    token: response.NextPollConfigurationToken,
    intervalSeconds: response.NextPollIntervalInSeconds ?? DEFAULT_POLL_INTERVAL_SECONDS,
    flags: body.length > 0 ? parse(new TextDecoder().decode(body)) : undefined,
  };
}

/** AppConfig refused the configuration token: expired, invalid, or used too early. */
function isTokenProblem(error: unknown): boolean {
  return error instanceof Error && error.name === "BadRequestException";
}

/** The retrieved feature-flags document: `{ "<flag>": { "enabled": true, … }, … }`. */
function parse(text: string): Map<string, boolean> {
  const document: unknown = JSON.parse(text);
  if (document === null || typeof document !== "object" || Array.isArray(document)) {
    throw new TypeError("the feature-flag document is not a JSON object");
  }
  const flags = new Map<string, boolean>();
  for (const [key, value] of Object.entries(document)) {
    flags.set(
      key,
      value !== null &&
        typeof value === "object" &&
        (value as { enabled?: unknown }).enabled === true,
    );
  }
  return flags;
}

function variable(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") throw new MissingEnvironmentVariableError(name);
  return value;
}

function describe(error: unknown): string {
  if (error instanceof MissingEnvironmentVariableError) {
    return `${error.name} ${error.variable}`;
  }
  if (error instanceof Error) {
    // AWS SDK errors are named after their code, such as ResourceNotFoundException.
    const metadata = (error as { $metadata?: unknown }).$metadata;
    return metadata === undefined ? error.name : `AWS ${error.name}`;
  }
  return typeof error;
}
