"""Minimal pytest-compatible helpers for environments where pytest is unavailable.

Only the features actually used by this repository's test suite are covered:
``pytest.raises`` and ``pytest.mark.parametrize``. When real pytest is
installed it is always preferred (see ``test_tasks.py``).
"""

from __future__ import annotations

import re
from types import TracebackType
from typing import Any


class RaisesContext:
    def __init__(self, expected: type[BaseException], match: str | None = None) -> None:
        self._expected = expected
        self._match = match
        self.value: BaseException | None = None

    def __enter__(self) -> RaisesContext:
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> bool:
        if exc_type is None or exc is None:
            raise AssertionError(f"DID NOT RAISE {self._expected!r}")
        if not issubclass(exc_type, self._expected):
            return False
        if self._match is not None and not re.search(self._match, str(exc)):
            raise AssertionError(f"Pattern {self._match!r} does not match {str(exc)!r}") from exc
        self.value = exc
        return True


def raises(expected: type[BaseException], match: str | None = None) -> RaisesContext:
    return RaisesContext(expected, match)


class _MarkDecorator:
    """Fallback for ``@pytest.mark.parametrize`` (sequential argument zip)."""

    def __call__(self, argnames: str, argvalues: Any) -> Any:
        names = [name.strip() for name in argnames.split(",")]

        def decorator(func: Any) -> Any:
            def wrapper(*args: Any, **kwargs: Any) -> Any:
                for values in argvalues:
                    vals = values if isinstance(values, tuple) else (values,)
                    kwargs.update(dict(zip(names, vals, strict=False)))
                    func(*args, **kwargs)

            return wrapper

        return decorator


class _MarkNamespace:
    def __getattr__(self, name: str) -> _MarkDecorator:
        return _MarkDecorator()


mark = _MarkNamespace()
