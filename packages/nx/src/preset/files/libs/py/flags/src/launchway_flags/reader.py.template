"""Reads feature flags from an AWS AppConfig feature-flags profile through the AppConfig Data API.

The state lives at module level, so it survives warm Lambda invocations: AppConfig is called at
most once per poll interval, and a failing AppConfig is retried at most every 30 seconds. Reading
a flag never raises: on any error it logs a warning and answers with the last known value, or
False. Short timeouts and a 2.5-second budget per refresh keep a slow AppConfig from holding up
the request that asks, and no lock is held while AppConfig is called: one thread refreshes, the
others answer from memory meanwhile.
"""

import json
import logging
import os
import threading
import time
from typing import Any

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

APPLICATION_VARIABLE = "LAUNCHWAY_FLAGS_APPLICATION"
ENVIRONMENT_VARIABLE = "LAUNCHWAY_FLAGS_ENVIRONMENT"
PROFILE_VARIABLE = "LAUNCHWAY_FLAGS_PROFILE"

# After an error, wait this long before calling AppConfig again.
RETRY_DELAY_SECONDS = 30
# Everything one refresh does (every attempt, retry pause and new session) fits in this time; then
# the refresh gives up and the caller gets the last known value. An API handler's own timeout is
# longer, so a slow AppConfig never makes the request time out.
REFRESH_BUDGET_SECONDS = 2.5
# A new session is not started for a refused token with less time than this left.
_MINIMUM_CALL_SECONDS = 0.5
# AppConfig always returns NextPollIntervalInSeconds; this is its default, used only if it doesn't.
DEFAULT_POLL_INTERVAL_SECONDS = 60

# At most 1 second to connect and 2 seconds to read, and 2 attempts in all (one retry), like the
# TypeScript twin. boto3's defaults (60 seconds each, more attempts) would hold a request until
# the Lambda function or API Gateway timed out when AppConfig is slow. total_max_attempts counts
# the first attempt; botocore's max_attempts would not.
CLIENT_CONFIG = Config(
    connect_timeout=1,
    read_timeout=2,
    retries={"total_max_attempts": 2, "mode": "standard"},
)

logger = logging.getLogger("launchway_flags")

# Replaced in tests to control the clock: the poll and retry schedule, and the refresh budget.
_monotonic = time.monotonic
_budget_clock = time.monotonic


class RefreshBudgetExceededError(Exception):
    """AppConfig did not answer within REFRESH_BUDGET_SECONDS."""


class MissingEnvironmentVariableError(Exception):
    """An environment variable the reader needs is not set."""

    def __init__(self, variable: str) -> None:
        super().__init__(variable)
        self.variable = variable


class _State:
    def __init__(self) -> None:
        self.client: Any = None
        # NextPollConfigurationToken of the last call; None means start a new session.
        self.token: str | None = None
        # time.monotonic() value before which AppConfig is not called.
        self.next_poll_at: float | None = None
        self.flags: dict[str, bool] | None = None
        # True while one thread calls AppConfig; the others answer from memory meanwhile.
        self.refreshing = False


_state = _State()
_lock = threading.Lock()


def is_enabled(name: str, *, client: Any = None) -> bool:
    """Whether the feature flag `name` is on in this environment.

    `client` is an `appconfigdata` boto3 client, for tests; by default one is created on first
    use and kept. Never raises: on error it returns the last known value of the flag, or False.
    While another thread is calling AppConfig, it answers at once with the last known value.
    """
    with _lock:
        # A reset() during the call replaces _state; this call then only touches the old one.
        state = _state
        now = _monotonic()
        if state.refreshing or (state.next_poll_at is not None and now < state.next_poll_at):
            return _value(state, name)
        state.refreshing = True
        token = state.token
    result = None
    try:
        # The network calls run without the lock: only this thread is refreshing.
        result = _fetch_within_budget(client, state, token)
    except Exception as error:
        logger.warning(
            "Feature flag %s: could not read AppConfig (%s); using the last known value",
            name,
            _describe(error),
        )
    finally:
        with _lock:
            _store(state, now, result)
            answer = _value(state, name)
    return answer


_Result = tuple[str, float, dict[str, bool] | None]


def _fetch_within_budget(client: Any, state: _State, token: str | None) -> _Result:
    """Runs the refresh in a worker thread and waits for it at most REFRESH_BUDGET_SECONDS.

    boto3 cannot cancel a call, so one that outlives the budget is left to finish on its own
    (its client timeouts bound it); its result is not used.
    """
    outcome: list[_Result | Exception] = []

    def work() -> None:
        try:
            appconfig = client if client is not None else _default_client(state)
            outcome.append(_fetch(appconfig, token, _budget_clock() + REFRESH_BUDGET_SECONDS))
        except Exception as error:
            outcome.append(error)

    worker = threading.Thread(target=work, name="launchway-flags-refresh", daemon=True)
    worker.start()
    worker.join(REFRESH_BUDGET_SECONDS)
    if not outcome:
        raise RefreshBudgetExceededError
    if isinstance(outcome[0], Exception):
        raise outcome[0]
    return outcome[0]


def _fetch(appconfig: Any, token: str | None, deadline: float) -> _Result:
    try:
        return _poll(appconfig, token)
    except ClientError as error:
        # A token from an earlier call can expire or be refused (BadRequestException): start a
        # new session once, now, rather than answering from memory for the next 30 seconds.
        if (
            token is None
            or _code(error) != "BadRequestException"
            or deadline - _budget_clock() < _MINIMUM_CALL_SECONDS
        ):
            raise
        return _poll(appconfig, None)


def _store(state: _State, now: float, result: _Result | None) -> None:
    """Records a refresh: its result, or (None) an error. Called with the lock held."""
    state.refreshing = False
    if result is None:
        state.token = None
        state.next_poll_at = now + RETRY_DELAY_SECONDS
        return
    state.token, interval, flags = result
    state.next_poll_at = now + interval
    if flags is not None:
        state.flags = flags
    elif state.flags is None:
        # Empty means unchanged since the last call; with nothing loaded yet, no flags.
        state.flags = {}


def reset() -> None:
    """Forgets the session, the flags and the client (for tests)."""
    global _state
    with _lock:
        _state = _State()


def _value(state: _State, name: str) -> bool:
    return (state.flags or {}).get(name, False)


def _poll(appconfig: Any, token: str | None) -> _Result:
    """Starts a session if `token` is None, then reads the configuration.

    Returns the next token, the poll interval in seconds and the flags (None when unchanged).
    """
    if token is None:
        session = appconfig.start_configuration_session(
            ApplicationIdentifier=_variable(APPLICATION_VARIABLE),
            EnvironmentIdentifier=_variable(ENVIRONMENT_VARIABLE),
            ConfigurationProfileIdentifier=_variable(PROFILE_VARIABLE),
        )
        token = session["InitialConfigurationToken"]
    response = appconfig.get_latest_configuration(ConfigurationToken=token)
    interval = response.get("NextPollIntervalInSeconds", DEFAULT_POLL_INTERVAL_SECONDS)
    body: bytes = response["Configuration"].read()
    return response["NextPollConfigurationToken"], interval, _parse(body) if body else None


def _parse(body: bytes) -> dict[str, bool]:
    document = json.loads(body)
    if not isinstance(document, dict):
        raise ValueError("the feature-flag document is not a JSON object")
    return {
        str(key): isinstance(value, dict) and value.get("enabled") is True
        for key, value in document.items()
    }


def _default_client(state: _State) -> Any:
    if state.client is None:
        state.client = boto3.client("appconfigdata", config=CLIENT_CONFIG)
    return state.client


def _variable(name: str) -> str:
    value = os.environ.get(name)
    if not value:
        raise MissingEnvironmentVariableError(name)
    return value


def _code(error: ClientError) -> str:
    return error.response.get("Error", {}).get("Code", "Unknown")


def _describe(error: Exception) -> str:
    """The error's type and code, never its message: messages may hold tokens or identifiers."""
    if isinstance(error, ClientError):
        return f"ClientError {_code(error)}"
    if isinstance(error, MissingEnvironmentVariableError):
        return f"MissingEnvironmentVariableError {error.variable}"
    return type(error).__name__
