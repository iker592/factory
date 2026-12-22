"""In-memory bounded TTL cache (buggy starter)."""

from __future__ import annotations

import time
from collections.abc import Callable
from typing import Any


class TTLCache:
    def __init__(self, max_size: int, clock: Callable[[], float] = time.monotonic) -> None:
        self._max_size = max_size
        self._clock = clock
        # BUG: no lock, plain dict without LRU refresh or expired pruning
        self._data: dict[str, tuple[Any, float]] = {}

    def set(self, key: str, value: Any, ttl_s: float) -> None:
        if len(self._data) >= self._max_size and key not in self._data:
            oldest = next(iter(self._data))
            del self._data[oldest]
        self._data[key] = (value, self._clock() + ttl_s)

    def get(self, key: str, default: Any = None) -> Any:
        entry = self._data.get(key)
        if entry is None:
            return default
        value, expires_at = entry
        if self._clock() >= expires_at:
            return default
        return value

    def get_or_set(self, key: str, factory: Callable[[], Any], ttl_s: float) -> Any:
        val = self.get(key)
        if val is not None:
            return val
        val = factory()
        self.set(key, val, ttl_s)
        return val

    def size(self) -> int:
        return len(self._data)
