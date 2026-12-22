import io
import json
import logging
import socket
import threading
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import boto3
import pytest
from botocore import UNSIGNED
from botocore.config import Config
from botocore.exceptions import ClientError
from botocore.response import StreamingBody
from botocore.stub import Stubber

import launchway_flags
from launchway_flags import (
    APPLICATION_VARIABLE,
    ENVIRONMENT_VARIABLE,
    PROFILE_VARIABLE,
    is_enabled,
    reader,
    reset,
)

APPLICATION = "app1234"
ENVIRONMENT = "env1234"
PROFILE = "prof1234"
INITIAL_TOKEN = "initial-token-secret"
NEXT_TOKEN = "next-token-secret"
LATER_TOKEN = "later-token-secret"
SESSION = "StartConfigurationSession"
LATEST = "GetLatestConfiguration"
DOCUMENT = {
    "order-item-count": {"enabled": True},
    "other": {"enabled": False, "attr": 1},
    "truthy": {"enabled": 1},
    "string": {"enabled": "true"},
    "not-an-object": True,
    "list": [{"enabled": True}],
}


class Clock:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


@pytest.fixture(autouse=True)
def clean_state() -> Iterator[None]:
    reset()
    yield
    reset()


@pytest.fixture
def clock(monkeypatch: pytest.MonkeyPatch) -> Clock:
    fake = Clock()
    monkeypatch.setattr(reader, "_monotonic", fake)
    return fake


@pytest.fixture
def environment(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(APPLICATION_VARIABLE, APPLICATION)
    monkeypatch.setenv(ENVIRONMENT_VARIABLE, ENVIRONMENT)
    monkeypatch.setenv(PROFILE_VARIABLE, PROFILE)


@pytest.fixture
def client() -> Any:
    # The stubber answers every call; unsigned, so no credentials are ever looked up.
    return boto3.client(
        "appconfigdata", region_name="us-east-1", config=Config(signature_version=UNSIGNED)
    )


@pytest.fixture
def stubber(client: Any) -> Iterator[Stubber]:
    with Stubber(client) as stub:
        yield stub
        stub.assert_no_pending_responses()


@pytest.fixture
def calls(client: Any) -> list[str]:
    # Every operation called on the client, in order, including one the stubber has no answer
    # for: is_enabled swallows the stubber's error, so the stubber alone can't prove "no call".
    made: list[str] = []

    def record(model: Any, **_: Any) -> None:
        made.append(model.name)

    client.meta.events.register("provide-client-params.appconfigdata", record)
    return made


def expect_session(stubber: Stubber, token: str = INITIAL_TOKEN) -> None:
    stubber.add_response(
        "start_configuration_session",
        {"InitialConfigurationToken": token},
        {
            "ApplicationIdentifier": APPLICATION,
            "EnvironmentIdentifier": ENVIRONMENT,
            "ConfigurationProfileIdentifier": PROFILE,
        },
    )


def expect_latest(
    stubber: Stubber,
    body: bytes,
    token: str = INITIAL_TOKEN,
    next_token: str = NEXT_TOKEN,
    interval: int = 45,
) -> None:
    stubber.add_response(
        "get_latest_configuration",
        {
            "NextPollConfigurationToken": next_token,
            "NextPollIntervalInSeconds": interval,
            "ContentType": "application/json",
            "Configuration": StreamingBody(io.BytesIO(body), len(body)),
        },
        {"ConfigurationToken": token},
    )


def document(flags: dict[str, object]) -> bytes:
    return json.dumps(flags).encode()


def expect_error(stubber: Stubber, operation: str, code: str = "BadRequestException") -> None:
    stubber.add_client_error(operation, service_error_code=code, http_status_code=400)


def assert_nothing_secret_logged(caplog: pytest.LogCaptureFixture, *secrets: str) -> None:
    text = caplog.text
    for secret in (
        INITIAL_TOKEN,
        NEXT_TOKEN,
        LATER_TOKEN,
        APPLICATION,
        ENVIRONMENT,
        PROFILE,
        *secrets,
    ):
        assert secret not in text


def test_exports_the_public_api() -> None:
    assert launchway_flags.APPLICATION_VARIABLE == "LAUNCHWAY_FLAGS_APPLICATION"
    assert launchway_flags.ENVIRONMENT_VARIABLE == "LAUNCHWAY_FLAGS_ENVIRONMENT"
    assert launchway_flags.PROFILE_VARIABLE == "LAUNCHWAY_FLAGS_PROFILE"


@pytest.mark.usefixtures("environment", "clock")
def test_first_call_starts_a_session_and_reads_the_flags(client: Any, stubber: Stubber) -> None:
    expect_session(stubber)
    expect_latest(stubber, document(DOCUMENT))
    assert is_enabled("order-item-count", client=client) is True


@pytest.mark.usefixtures("environment", "clock")
@pytest.mark.parametrize(
    ("name", "expected"),
    [
        ("order-item-count", True),
        ("other", False),
        ("truthy", False),
        ("string", False),
        ("not-an-object", False),
        ("list", False),
        ("unknown", False),
    ],
)
def test_a_flag_is_on_only_if_enabled_is_exactly_true(
    client: Any, stubber: Stubber, name: str, expected: bool
) -> None:
    expect_session(stubber)
    expect_latest(stubber, document(DOCUMENT))
    assert is_enabled(name, client=client) is expected


@pytest.mark.usefixtures("environment")
def test_answers_from_memory_within_the_poll_interval(
    client: Any, stubber: Stubber, clock: Clock, calls: list[str]
) -> None:
    expect_session(stubber)
    expect_latest(stubber, document(DOCUMENT), interval=45)
    assert is_enabled("order-item-count", client=client) is True
    clock.now += 44.9
    assert is_enabled("order-item-count", client=client) is True
    assert is_enabled("other", client=client) is False
    assert calls == [SESSION, LATEST]


@pytest.mark.usefixtures("environment")
def test_after_the_interval_polls_with_the_next_token_and_no_new_session(
    client: Any, stubber: Stubber, clock: Clock, calls: list[str]
) -> None:
    expect_session(stubber)
    expect_latest(stubber, document({"a": {"enabled": True}}), interval=45)
    expect_latest(
        stubber,
        document({"a": {"enabled": False}, "b": {"enabled": True}}),
        token=NEXT_TOKEN,
        next_token=LATER_TOKEN,
    )
    assert is_enabled("a", client=client) is True
    clock.now += 45
    assert is_enabled("a", client=client) is False
    assert is_enabled("b", client=client) is True
    assert calls == [SESSION, LATEST, LATEST]


@pytest.mark.usefixtures("environment")
def test_an_empty_configuration_keeps_the_previous_flags(
    client: Any, stubber: Stubber, clock: Clock
) -> None:
    expect_session(stubber)
    expect_latest(stubber, document({"a": {"enabled": True}}), interval=45)
    expect_latest(stubber, b"", token=NEXT_TOKEN, next_token=LATER_TOKEN, interval=45)
    expect_latest(stubber, document({"a": {"enabled": False}}), token=LATER_TOKEN)
    assert is_enabled("a", client=client) is True
    clock.now += 45
    assert is_enabled("a", client=client) is True
    clock.now += 45
    assert is_enabled("a", client=client) is False


@pytest.mark.usefixtures("environment", "clock")
def test_an_empty_first_configuration_means_no_flags(
    client: Any, stubber: Stubber, calls: list[str]
) -> None:
    expect_session(stubber)
    expect_latest(stubber, b"")
    assert is_enabled("a", client=client) is False
    # Within the interval: answered from memory, no call.
    assert is_enabled("b", client=client) is False
    assert calls == [SESSION, LATEST]


@pytest.mark.usefixtures("environment", "clock")
def test_an_error_with_no_flags_returns_false_and_logs_a_warning(
    client: Any, stubber: Stubber, caplog: pytest.LogCaptureFixture
) -> None:
    body = document({"a": {"enabled": True, "secret-attribute": "body-value"}})
    expect_session(stubber)
    stubber.add_client_error(
        "get_latest_configuration",
        service_error_code="ResourceNotFoundException",
        service_message=f"token {INITIAL_TOKEN} body {body.decode()}",
        http_status_code=404,
    )
    with caplog.at_level(logging.WARNING, logger="launchway_flags"):
        assert is_enabled("a", client=client) is False
    [record] = caplog.records
    assert record.levelno == logging.WARNING
    assert record.name == "launchway_flags"
    assert record.getMessage() == (
        "Feature flag a: could not read AppConfig (ClientError ResourceNotFoundException); "
        "using the last known value"
    )
    assert_nothing_secret_logged(caplog, "body-value", "secret-attribute")


@pytest.mark.usefixtures("environment")
def test_an_error_after_a_load_returns_the_last_known_value(
    client: Any, stubber: Stubber, clock: Clock, caplog: pytest.LogCaptureFixture
) -> None:
    expect_session(stubber)
    expect_latest(stubber, document({"a": {"enabled": True}}), interval=45)
    expect_error(stubber, "get_latest_configuration", "ThrottlingException")
    assert is_enabled("a", client=client) is True
    clock.now += 45
    with caplog.at_level(logging.WARNING, logger="launchway_flags"):
        assert is_enabled("a", client=client) is True
        assert is_enabled("unknown", client=client) is False
    assert "ClientError ThrottlingException" in caplog.text
    assert_nothing_secret_logged(caplog)


@pytest.mark.usefixtures("environment")
def test_after_an_error_waits_30_seconds_then_starts_a_new_session(
    client: Any, stubber: Stubber, clock: Clock, calls: list[str]
) -> None:
    expect_session(stubber)
    expect_latest(stubber, document({"a": {"enabled": True}}), interval=45)
    # Any error but a refused token (BadRequestException) waits 30 seconds.
    expect_error(stubber, "get_latest_configuration", "InternalServerException")
    assert is_enabled("a", client=client) is True
    clock.now += 45
    assert is_enabled("a", client=client) is True  # the error: last known value
    assert calls == [SESSION, LATEST, LATEST]
    clock.now += 29.9
    assert is_enabled("a", client=client) is True  # during the retry delay: no call
    assert calls == [SESSION, LATEST, LATEST]
    clock.now += 0.1
    expect_session(stubber, token="second-session-token")
    expect_latest(stubber, document({"a": {"enabled": False}}), token="second-session-token")
    assert is_enabled("a", client=client) is False
    assert calls == [SESSION, LATEST, LATEST, SESSION, LATEST]


@pytest.mark.usefixtures("environment")
def test_with_no_flags_returns_false_without_calls_during_the_retry_delay(
    client: Any, stubber: Stubber, clock: Clock, calls: list[str]
) -> None:
    expect_error(stubber, "start_configuration_session", "ResourceNotFoundException")
    assert is_enabled("a", client=client) is False
    clock.now += 29
    assert is_enabled("a", client=client) is False
    assert calls == [SESSION]
    clock.now += 1
    expect_session(stubber)
    expect_latest(stubber, document({"a": {"enabled": True}}))
    assert is_enabled("a", client=client) is True
    assert calls == [SESSION, SESSION, LATEST]


@pytest.mark.usefixtures("clock")
@pytest.mark.parametrize("missing", [APPLICATION_VARIABLE, ENVIRONMENT_VARIABLE, PROFILE_VARIABLE])
def test_a_missing_environment_variable_returns_false_with_a_warning(
    client: Any,
    stubber: Stubber,
    calls: list[str],
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    missing: str,
) -> None:
    monkeypatch.setenv(APPLICATION_VARIABLE, APPLICATION)
    monkeypatch.setenv(ENVIRONMENT_VARIABLE, ENVIRONMENT)
    monkeypatch.setenv(PROFILE_VARIABLE, PROFILE)
    monkeypatch.delenv(missing)
    with caplog.at_level(logging.WARNING, logger="launchway_flags"):
        assert is_enabled("a", client=client) is False
    assert f"MissingEnvironmentVariableError {missing}" in caplog.text
    assert_nothing_secret_logged(caplog)
    assert calls == []


@pytest.mark.usefixtures("environment")
@pytest.mark.parametrize(
    ("body", "error"),
    [(b"not json", "JSONDecodeError"), (b"[1, 2]", "ValueError"), (b"true", "ValueError")],
    ids=["invalid-json", "array", "boolean"],
)
def test_a_body_that_is_not_a_json_object_is_handled_like_an_error(
    client: Any,
    stubber: Stubber,
    clock: Clock,
    caplog: pytest.LogCaptureFixture,
    calls: list[str],
    body: bytes,
    error: str,
) -> None:
    expect_session(stubber)
    expect_latest(stubber, document({"a": {"enabled": True}}), interval=45)
    expect_latest(stubber, body, token=NEXT_TOKEN, next_token=LATER_TOKEN)
    assert is_enabled("a", client=client) is True
    clock.now += 45
    with caplog.at_level(logging.WARNING, logger="launchway_flags"):
        assert is_enabled("a", client=client) is True
    assert error in caplog.text
    assert_nothing_secret_logged(caplog, body.decode())
    # The token was discarded: once the delay has passed, a new session starts.
    clock.now += 30
    expect_session(stubber, token="second-session-token")
    expect_latest(stubber, document({"a": {"enabled": False}}), token="second-session-token")
    assert is_enabled("a", client=client) is False
    assert calls == [SESSION, LATEST, LATEST, SESSION, LATEST]


@pytest.mark.usefixtures("environment", "clock")
def test_creates_one_default_client_lazily_and_keeps_it(
    client: Any, stubber: Stubber, monkeypatch: pytest.MonkeyPatch
) -> None:
    created: list[str] = []

    def fake_client(service: str, *, config: Config) -> Any:
        assert config is reader.CLIENT_CONFIG
        created.append(service)
        return client

    monkeypatch.setattr(boto3, "client", fake_client)
    assert created == []
    expect_session(stubber)
    expect_latest(stubber, document({"a": {"enabled": True}}), interval=0)
    expect_latest(stubber, document({"a": {"enabled": False}}), token=NEXT_TOKEN)
    assert is_enabled("a") is True
    assert is_enabled("a") is False
    assert created == ["appconfigdata"]


def test_the_default_client_has_short_timeouts_and_two_attempts(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    # A fresh default session that reads no file on this machine and makes no network call:
    # creating a client resolves credentials, which would otherwise try the EC2 metadata address.
    monkeypatch.setattr(boto3, "DEFAULT_SESSION", None)
    monkeypatch.setenv("AWS_DEFAULT_REGION", "us-east-1")
    monkeypatch.setenv("AWS_ACCESS_KEY_ID", "placeholder")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "placeholder")
    monkeypatch.setenv("AWS_EC2_METADATA_DISABLED", "true")
    monkeypatch.setenv("AWS_CONFIG_FILE", str(tmp_path / "config"))
    monkeypatch.setenv("AWS_SHARED_CREDENTIALS_FILE", str(tmp_path / "credentials"))
    config = reader._default_client(reader._State()).meta.config  # pyright: ignore[reportPrivateUsage]
    assert config.connect_timeout == 1
    assert config.read_timeout == 2
    assert config.retries == {"total_max_attempts": 2, "mode": "standard"}


@pytest.mark.usefixtures("environment")
def test_a_refused_token_starts_a_new_session_at_once(
    client: Any,
    stubber: Stubber,
    clock: Clock,
    calls: list[str],
    caplog: pytest.LogCaptureFixture,
) -> None:
    expect_session(stubber)
    expect_latest(stubber, document({"a": {"enabled": True}}), interval=45)
    expect_error(stubber, "get_latest_configuration", "BadRequestException")
    expect_session(stubber, token="second-session-token")
    expect_latest(
        stubber,
        document({"a": {"enabled": False}}),
        token="second-session-token",
        next_token=LATER_TOKEN,
        interval=45,
    )
    expect_latest(stubber, document({"a": {"enabled": True}}), token=LATER_TOKEN)
    assert is_enabled("a", client=client) is True
    clock.now += 45
    with caplog.at_level(logging.WARNING, logger="launchway_flags"):
        # Fresh, not the remembered value, and no warning: the new session answered.
        assert is_enabled("a", client=client) is False
    assert caplog.records == []
    assert calls == [SESSION, LATEST, LATEST, SESSION, LATEST]
    # The new session's token is used next, with no 30-second retry delay in between.
    clock.now += 45
    assert is_enabled("a", client=client) is True
    assert calls == [SESSION, LATEST, LATEST, SESSION, LATEST, LATEST]


@pytest.mark.usefixtures("environment")
def test_a_refused_token_starts_only_one_new_session_then_waits(
    client: Any,
    stubber: Stubber,
    clock: Clock,
    calls: list[str],
    caplog: pytest.LogCaptureFixture,
) -> None:
    expect_session(stubber)
    expect_latest(stubber, document({"a": {"enabled": True}}), interval=45)
    expect_error(stubber, "get_latest_configuration", "BadRequestException")
    expect_session(stubber, token="second-session-token")
    expect_error(stubber, "get_latest_configuration", "BadRequestException")
    assert is_enabled("a", client=client) is True
    clock.now += 45
    with caplog.at_level(logging.WARNING, logger="launchway_flags"):
        assert is_enabled("a", client=client) is True
    assert "ClientError BadRequestException" in caplog.text
    assert calls == [SESSION, LATEST, LATEST, SESSION, LATEST]
    clock.now += 29.9
    assert is_enabled("a", client=client) is True
    assert len(calls) == 5


@pytest.mark.usefixtures("environment", "clock")
def test_a_refused_token_from_a_new_session_is_not_retried(
    client: Any, stubber: Stubber, calls: list[str]
) -> None:
    expect_session(stubber)
    expect_error(stubber, "get_latest_configuration", "BadRequestException")
    assert is_enabled("a", client=client) is False
    assert calls == [SESSION, LATEST]


class SlowClient:
    """An appconfigdata client whose reads wait until `release` is set."""

    def __init__(self, flags: dict[str, object]) -> None:
        self.body = document(flags)
        self.release = threading.Event()
        self.reading = threading.Event()
        self.reads = 0

    def start_configuration_session(self, **_: str) -> dict[str, str]:
        return {"InitialConfigurationToken": INITIAL_TOKEN}

    def get_latest_configuration(self, **_: str) -> dict[str, Any]:
        self.reads += 1
        self.reading.set()
        assert self.release.wait(timeout=10)
        return {
            "NextPollConfigurationToken": NEXT_TOKEN,
            "NextPollIntervalInSeconds": 45,
            "Configuration": StreamingBody(io.BytesIO(self.body), len(self.body)),
        }


@pytest.mark.usefixtures("environment", "clock")
@pytest.mark.parametrize("loaded", [True, False], ids=["last-known", "nothing-loaded"])
def test_a_slow_refresh_does_not_hold_up_other_threads(loaded: bool, clock: Clock) -> None:
    slow = SlowClient({"a": {"enabled": False}})
    if loaded:
        fast = SlowClient({"a": {"enabled": True}})
        fast.release.set()
        assert is_enabled("a", client=fast) is True
        clock.now += 45
    answers: list[bool] = []
    refresher = threading.Thread(target=lambda: answers.append(is_enabled("a", client=slow)))
    refresher.start()
    try:
        assert slow.reading.wait(timeout=5)
        started = time.monotonic()
        # The last known value (or False), at once and without a second call to AppConfig.
        assert is_enabled("a", client=slow) is loaded
        assert time.monotonic() - started < 0.5
        assert slow.reads == 1
    finally:
        slow.release.set()
        refresher.join(timeout=5)
    assert answers == [False]
    assert is_enabled("a", client=slow) is False
    assert slow.reads == 1


@pytest.mark.usefixtures("environment", "clock")
def test_a_server_that_never_answers_costs_at_most_the_refresh_budget(
    caplog: pytest.LogCaptureFixture,
) -> None:
    # A local server that accepts connections and never answers: no AWS call.
    connections: list[socket.socket] = []
    listener = socket.create_server(("127.0.0.1", 0))
    listener.settimeout(0.2)
    stop = threading.Event()

    def accept() -> None:
        while not stop.is_set():
            try:
                connections.append(listener.accept()[0])
            except TimeoutError:
                continue

    acceptor = threading.Thread(target=accept)
    acceptor.start()
    slow = boto3.client(
        "appconfigdata",
        region_name="us-east-1",
        endpoint_url=f"http://127.0.0.1:{listener.getsockname()[1]}",
        config=Config(signature_version=UNSIGNED).merge(reader.CLIENT_CONFIG),
    )
    try:
        started = time.monotonic()
        with caplog.at_level(logging.WARNING, logger="launchway_flags"):
            assert is_enabled("a", client=slow) is False
        seconds = time.monotonic() - started
    finally:
        stop.set()
        acceptor.join()
        for connection in connections:
            connection.close()
        listener.close()
    # The first attempt times out after 2 seconds; the budget ends the retry.
    assert 1 <= len(connections) <= 2
    assert 2.4 <= seconds < 3
    assert "(RefreshBudgetExceededError)" in caplog.text


@pytest.mark.usefixtures("environment")
def test_a_refresh_that_outlives_the_budget_falls_back_and_waits_30_seconds(
    clock: Clock, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(reader, "REFRESH_BUDGET_SECONDS", 0.2)
    fast = SlowClient({"a": {"enabled": True}})
    fast.release.set()
    assert is_enabled("a", client=fast) is True
    clock.now += 45
    hanging = SlowClient({"a": {"enabled": False}})  # not released until the end
    try:
        started = time.monotonic()
        assert is_enabled("a", client=hanging) is True
        assert time.monotonic() - started < 1
        clock.now += 29.9
        assert is_enabled("a", client=hanging) is True
        assert hanging.reads == 1
    finally:
        hanging.release.set()


class RefusingClient:
    """Answers the first read, then refuses the next token after using 2.1 s of the budget."""

    def __init__(self, budget_clock: Clock) -> None:
        self.budget_clock = budget_clock
        self.calls: list[str] = []

    def start_configuration_session(self, **_: str) -> dict[str, str]:
        self.calls.append(SESSION)
        return {"InitialConfigurationToken": INITIAL_TOKEN}

    def get_latest_configuration(self, *, ConfigurationToken: str) -> dict[str, Any]:
        self.calls.append(LATEST)
        if ConfigurationToken == INITIAL_TOKEN:
            body = document({"a": {"enabled": True}})
            return {
                "NextPollConfigurationToken": NEXT_TOKEN,
                "NextPollIntervalInSeconds": 45,
                "Configuration": StreamingBody(io.BytesIO(body), len(body)),
            }
        self.budget_clock.now += 2.1
        raise ClientError(
            {"Error": {"Code": "BadRequestException", "Message": "expired"}},
            "GetLatestConfiguration",
        )


@pytest.mark.usefixtures("environment")
def test_a_refused_token_starts_no_new_session_with_under_half_a_second_left(
    clock: Clock, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    budget_clock = Clock()
    monkeypatch.setattr(reader, "_budget_clock", budget_clock)
    refusing = RefusingClient(budget_clock)
    assert is_enabled("a", client=refusing) is True
    clock.now += 45
    with caplog.at_level(logging.WARNING, logger="launchway_flags"):
        assert is_enabled("a", client=refusing) is True
    assert "ClientError BadRequestException" in caplog.text
    assert refusing.calls == [SESSION, LATEST, LATEST]
