#!/usr/bin/env bash
set -euo pipefail

python3 -m unittest discover -v

python3 - <<'PY'
import threading
import time
from ttl_cache import TTLCache

# Deterministic clock tests
now = [100.0]
cache = TTLCache(max_size=2, clock=lambda: now[0])
cache.set("a", 1, ttl_s=5.0)
cache.set("b", 2, ttl_s=10.0)
assert cache.get("a") == 1  # "a" is now MRU, "b" is LRU
cache.set("c", 3, ttl_s=10.0)  # evicts "b"
assert cache.get("b") is None
assert cache.get("a") == 1
assert cache.get("c") == 3
now[0] = 106.0  # "a" expired
assert cache.size() == 1
assert cache.get("a") is None

# Concurrency test: get_or_set must invoke factory exactly once per key
calls = 0
calls_lock = threading.Lock()
conc = TTLCache(max_size=16)

def slow_factory() -> str:
    nonlocal calls
    time.sleep(0.01)
    with calls_lock:
        calls += 1
    return "computed"

barrier = threading.Barrier(12)
results: list[str] = []
res_lock = threading.Lock()

def worker() -> None:
    barrier.wait()
    v = conc.get_or_set("hot", slow_factory, ttl_s=5.0)
    with res_lock:
        results.append(v)

threads = [threading.Thread(target=worker) for _ in range(12)]
for t in threads:
    t.start()
for t in threads:
    t.join()

assert results == ["computed"] * 12, results
assert calls == 1, f"expected factory called once, got {calls}"
print("OK")
PY
