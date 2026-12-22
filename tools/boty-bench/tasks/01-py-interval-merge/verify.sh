#!/usr/bin/env bash
set -euo pipefail

python3 -m unittest discover -v

python3 - <<'PY'
from intervals import merge_intervals, subtract_interval

# Input immutability + unsorted + touching + nested
src = [(10, 12), (1, 3), (3, 5), (2, 4), (15, 20), (16, 18)]
snapshot = list(src)
assert merge_intervals(src) == [(1, 5), (10, 12), (15, 20)], merge_intervals(src)
assert src == snapshot, "merge_intervals mutated its input"
assert merge_intervals([]) == []

# Split in middle, clip left, clip right, full cover
assert subtract_interval([(0, 10)], (3, 7)) == [(0, 3), (7, 10)]
assert subtract_interval([(0, 5), (6, 10)], (4, 8)) == [(0, 4), (8, 10)]
assert subtract_interval([(1, 4), (2, 6)], (0, 10)) == []
assert subtract_interval([(0, 5)], (5, 8)) == [(0, 5)]
print("OK")
PY
