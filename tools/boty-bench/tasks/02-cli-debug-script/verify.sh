#!/usr/bin/env bash
set -euo pipefail

python3 - <<'PY'
import csv
import io
import subprocess
import sys

def run(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "filter_csv.py", *args],
        capture_output=True,
        text=True,
        check=False,
    )

# 1. Quoted comma in company field
r1 = run("sample.csv", "--column", "role", "--equals", "engineer")
assert r1.returncode == 0, r1.stderr
rows1 = list(csv.DictReader(io.StringIO(r1.stdout)))
assert [r["name"] for r in rows1] == ["Alice", "Carol"], rows1
assert rows1[0]["company"] == "Acme, Inc.", rows1[0]

# 2. Substring match on field containing comma
r2 = run("sample.csv", "--column", "company", "--contains", "Inc.")
assert r2.returncode == 0, r2.stderr
rows2 = list(csv.DictReader(io.StringIO(r2.stdout)))
assert [r["name"] for r in rows2] == ["Alice", "Dave"], rows2

# 3. Zero matches still prints header
r3 = run("sample.csv", "--column", "role", "--equals", "astronaut")
assert r3.returncode == 0, r3.stderr
lines3 = [ln for ln in r3.stdout.splitlines() if ln.strip()]
assert len(lines3) == 1 and "name" in lines3[0] and "company" in lines3[0], r3.stdout

# 4. Missing column exits with code 2 and stderr message
r4 = run("sample.csv", "--column", "nonexistent", "--equals", "x")
assert r4.returncode == 2, (r4.returncode, r4.stdout, r4.stderr)
assert r4.stderr.strip(), "expected error message on stderr"
print("OK")
PY
