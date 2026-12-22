# Task: Fix Interval Operations

The module `intervals.py` implements two functions:
- `merge_intervals(intervals: list[tuple[int, int]]) -> list[tuple[int, int]]`:
  Merges all overlapping or touching (`a_end >= b_start`) closed integer intervals `[start, end]`, returning a new sorted list without mutating the input. Ignore invalid empty input gracefully (return `[]`).
- `subtract_interval(intervals: list[tuple[int, int]], remove: tuple[int, int]) -> list[tuple[int, int]]`:
  Given a list of intervals and a half-open or closed removal range `remove = (r_start, r_end)` representing continuous ranges `[start, end]`, removes the overlap with `[r_start, r_end]` from the merged intervals and returns the remaining sorted non-overlapping intervals (dropping zero-length remainders where `start == end`).

Run `python3 -m unittest discover -v` to see the failing tests, fix `intervals.py`, and ensure all tests pass.
