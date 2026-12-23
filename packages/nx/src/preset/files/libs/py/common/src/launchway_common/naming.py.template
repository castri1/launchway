import re

_CAMEL_BOUNDARY = re.compile(r"([a-z0-9])([A-Z])")
_SEPARATORS = re.compile(r"[\s_-]+")


def to_kebab_case(value: str) -> str:
    """Turn a name such as ``OrdersApi`` or ``invoice_worker`` into ``orders-api``.

    Mirrors ``toKebabCase`` in ``@launchway/common``.
    """
    spaced = _CAMEL_BOUNDARY.sub(r"\1-\2", value)
    return _SEPARATORS.sub("-", spaced).strip("-").lower()
