# Task: Fix Concurrency & Expiry Bugs in `ttl_cache.py`

`ttl_cache.py` implements an in-memory bounded `TTLCache(max_size: int, clock=time.monotonic)` with methods:
- `set(key, value, ttl_s: float) -> None`: stores `value` expiring at `clock() + ttl_s`. Evicts expired items first; if still at capacity when inserting a new key, evicts the least-recently-used key.
- `get(key, default=None)`: returns value if present and not expired (`now < expires_at`), refreshing recency; otherwise removes expired entry if present and returns `default`.
- `get_or_set(key, factory, ttl_s: float)`: atomically returns cached non-expired value or calls `factory()` once under lock, caches it, and returns it.
- `size() -> int`: returns the count of currently non-expired entries.

Fix the thread-safety, expiry, and LRU eviction bugs in `ttl_cache.py` so `python3 -m unittest discover -v` passes reliably under concurrent threads.
