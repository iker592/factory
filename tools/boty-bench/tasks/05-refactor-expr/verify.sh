#!/usr/bin/env bash
set -euo pipefail

python3 -m unittest discover -v

python3 - <<'PY'
import ast
import math
from pathlib import Path
from expr import evaluate

# Ensure eval/exec are not used
tree = ast.parse(Path("expr.py").read_text(encoding="utf-8"))
for node in ast.walk(tree):
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Name):
        assert node.func.id not in ("eval", "exec"), f"Forbidden call to {node.func.id}"

assert math.isclose(evaluate("2 + 3 * 4"), 14.0)
assert math.isclose(evaluate("(2 + 3) * 4"), 20.0)
assert math.isclose(evaluate("10 - 3 - 2"), 5.0)
assert math.isclose(evaluate("20 / 4 / 2"), 2.5)
assert math.isclose(evaluate("-3 + 5 * -(2 - 4)"), 7.0)
assert math.isclose(evaluate("3.5 * 2 + 1.5 / 0.5"), 10.0)

for bad in ["", "   ", "2 +", "(1 + 2", "1 2", "2 * * 3", "__import__('os')"]:
    try:
        evaluate(bad)
    except ValueError:
        pass
    else:
        raise AssertionError(f"Expected ValueError for {bad!r}")

try:
    evaluate("10 / (5 - 5)")
except ZeroDivisionError:
    pass
else:
    raise AssertionError("Expected ZeroDivisionError")

print("OK")
PY
