# launchway-flags

Reads Launchway feature flags at runtime, in Python Lambda functions. The flags live in an AWS
AppConfig feature-flags profile; this library reads them through the AppConfig Data API. Its
TypeScript twin is `@launchway/flags`, and both behave the same.

```python
from launchway_flags import is_enabled

if is_enabled("order-item-count"):
    ...
```

A Python project uses it as a library of the uv workspace: add it to the project's
`app/pyproject.toml`, then run `uv lock`. `pythonCode()` bundles it into the function with the
project's code.

```toml
[project]
dependencies = [
  "launchway-flags",
]

[tool.uv.sources]
launchway-flags = { workspace = true }
```

The function's infrastructure grants it the flags of its domain with
`DomainFlags.fromDomain(stack, "<domain>").grantRead(fn)` (`@launchway/cdk-patterns`).

The CDK pattern sets three environment variables on the function, which this library reads:
`LAUNCHWAY_FLAGS_APPLICATION`, `LAUNCHWAY_FLAGS_ENVIRONMENT` and `LAUNCHWAY_FLAGS_PROFILE`
(the AppConfig application, environment and configuration profile IDs).

How it behaves:

- The session and the flags are kept at module level, so they survive warm invocations.
  AppConfig is called at most once per poll interval (the `NextPollIntervalInSeconds` it
  returns); between polls the answer comes from memory.
- A flag is on only if its value is an object whose `enabled` is exactly `true`. An unknown flag
  is off.
- Calls to AppConfig have short timeouts (`CLIENT_CONFIG` in `reader.py`): 1 second to connect,
  2 seconds to read, and 2 attempts in all (`total_max_attempts`). On top of that, a refresh has
  a budget of 2.5 seconds in total (`REFRESH_BUDGET_SECONDS`), covering every attempt, retry
  pause and new session. The refresh runs in a worker thread that the caller waits for at most
  that long; boto3 cannot cancel a call, so a late one finishes on its own and its answer is not
  used. A slow AppConfig therefore delays the refreshing call by about 2.5 seconds at most, then
  the reader falls back (last known value, then the 30-second wait), well before a Lambda
  function or API Gateway timeout.
- No lock is held while AppConfig is called. One thread refreshes; any other thread that asks
  meanwhile gets the last known value (or `False`) at once, without waiting.
- `is_enabled` never raises. On any error (AppConfig, a timeout, invalid document, a missing
  environment variable) it logs a warning on the `launchway_flags` logger with the flag name and
  the error type, returns the last known value (or `False`), starts a new session on the next
  attempt and waits 30 seconds before calling AppConfig again.
- One exception: if AppConfig refuses the token of an earlier poll (`BadRequestException`, for
  example an expired session), the reader starts a new session at once, in the same call, if at
  least 0.5 seconds of the budget are left, and only falls back to the last known value and the
  30-second wait if that fails too.

In tests, pass a stubbed `appconfigdata` client with `is_enabled(name, client=...)` and call
`reset()` between tests. See `tests/test_reader.py`.
