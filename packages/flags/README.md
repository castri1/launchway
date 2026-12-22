# @launchway/flags

Reads a domain's feature flags at runtime, in TypeScript Lambda functions. The flags live in the
domain's AWS AppConfig feature-flags profile, which `domains/<domain>/infra/flags.json` defines
(see `DomainFlags` in `@launchway/cdk-patterns`). The Python twin is `launchway_flags`
(`libs/py/flags`), and both behave the same.

```ts
import { isEnabled } from "@launchway/flags";

if (await isEnabled("order-item-count")) {
  // …
}
```

The function needs `DomainFlags.fromDomain(stack, "<domain>").grantRead(fn)` in its infra. That
grants `appconfig:StartConfigurationSession` and `appconfig:GetLatestConfiguration` on the
domain's configuration in this environment, and sets the three environment variables this
library reads: `LAUNCHWAY_FLAGS_APPLICATION`, `LAUNCHWAY_FLAGS_ENVIRONMENT` and
`LAUNCHWAY_FLAGS_PROFILE` (AppConfig IDs).

How it behaves:

- The session and the flags are kept in module scope, so they survive warm invocations.
  AppConfig is called at most once per poll interval (the `NextPollIntervalInSeconds` it
  returns, 60 seconds by default); between polls the answer comes from memory. A flag turned off
  therefore takes effect within about a minute in each warm function. Concurrent calls share one
  refresh.
- A flag is on only if its value is an object whose `enabled` is exactly `true`. An unknown flag
  is off.
- Calls to AppConfig have short timeouts (`CLIENT_CONFIG` in `src/flags.ts`): 1 second to
  connect, 2 seconds per request, and 2 attempts in all. On top of that, a refresh has a budget
  of 2.5 seconds in total (`REFRESH_BUDGET_MS`), covering every attempt, retry pause and new
  session; when it runs out, an abort signal cancels the request in flight. A slow AppConfig
  therefore delays the refreshing call by about 2.5 seconds at most, then the reader falls back
  (last known value, then the 30-second wait), well before a Lambda function or API Gateway
  timeout.
- `isEnabled` never throws. On any error (AppConfig, a timeout, an invalid document, a missing
  environment variable) it logs a warning with the flag name and the error's type (never its
  message, the token or the IDs), returns the last known value (or `false`), starts a new
  session on the next attempt and waits 30 seconds before calling AppConfig again.
- One exception: if AppConfig refuses the token of an earlier poll (`BadRequestException`, for
  example an expired session), the reader starts a new session at once, in the same call, if at
  least 0.5 seconds of the budget are left, and only falls back to the last known value and the
  30-second wait if that fails too.

AppConfig charges per request ($0.0000002 per configuration request and $0.0008 per
configuration received, December 2026), with no fixed cost; polling once a minute per warm
function keeps it small.

In tests, mock `AppConfigDataClient` with `aws-sdk-client-mock` and call `resetFlags()` between
tests; see `src/flags.test.ts` (`src/flags.timeout.test.ts` checks the timeouts against a
local server that never answers). A handler's own tests can instead mock this module
(`vi.mock("@launchway/flags")`).
