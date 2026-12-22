#!/usr/bin/env bash
set -euo pipefail

python3 -m unittest discover -v

python3 - <<'PY'
from config_merge import deep_merge

base = {
    "db": {"host": "localhost", "port": 5432, "ssl": True},
    "tags": ["a", "b"],
    "deprecated": "yes",
}
override = {
    "db": {"port": 6432, "ssl": None, "pool": 10},
    "tags": ["c"],
    "deprecated": None,
}
merged = deep_merge(base, override)
assert merged == {
    "db": {"host": "localhost", "port": 6432, "pool": 10},
    "tags": ["c"],
}, merged
assert base["db"]["port"] == 5432 and base["db"]["ssl"] is True
assert "deprecated" in base
merged["tags"].append("mutated")
assert override["tags"] == ["c"], "output shares list reference with override"
print("OK")
PY
