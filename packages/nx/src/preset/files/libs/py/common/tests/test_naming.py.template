import pytest

from launchway_common import to_kebab_case


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        ("OrdersApi", "orders-api"),
        ("invoice_worker", "invoice-worker"),
        ("  already-kebab  ", "already-kebab"),
    ],
)
def test_to_kebab_case(value: str, expected: str) -> None:
    assert to_kebab_case(value) == expected
