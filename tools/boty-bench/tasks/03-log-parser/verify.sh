#!/usr/bin/env bash
set -euo pipefail

python3 - <<'PY'
import json
import subprocess
import sys
import tempfile

res = subprocess.run(
    [sys.executable, "parse_logs.py", "access.log"],
    capture_output=True,
    text=True,
    check=True,
)
data = json.loads(res.stdout)
assert data["total_requests"] == 10, data
assert data["malformed_lines"] == 2, data
assert data["status_counts"] == {"2xx": 4, "3xx": 1, "4xx": 1, "5xx": 4}, data
# Latencies sorted: [12, 18, 25, 30, 40, 55, 110, 220, 450, 900] -> ceil(9.5)-1 = 9 -> 900
assert data["p95_latency_ms"] == 900, data
assert data["top_error_endpoints"] == [
    {"path": "/api/checkout", "errors": 2},
    {"path": "/api/auth", "errors": 1},
    {"path": "/api/search", "errors": 1},
], data

# Empty file edge case
with tempfile.NamedTemporaryFile("w", suffix=".log", delete=True) as tf:
    tf.write("\n   \n")
    tf.flush()
    r2 = subprocess.run(
        [sys.executable, "parse_logs.py", tf.name],
        capture_output=True,
        text=True,
        check=True,
    )
    d2 = json.loads(r2.stdout)
    assert d2 == {
        "total_requests": 0,
        "malformed_lines": 0,
        "status_counts": {"2xx": 0, "3xx": 0, "4xx": 0, "5xx": 0},
        "p95_latency_ms": 0,
        "top_error_endpoints": [],
    }, d2

print("OK")
PY
