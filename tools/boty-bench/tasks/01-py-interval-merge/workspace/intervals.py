"""Interval merging and subtraction utilities."""

from __future__ import annotations


def merge_intervals(intervals: list[tuple[int, int]]) -> list[tuple[int, int]]:
    if not intervals:
        return []
    # BUG: mutates input in place, misses touching intervals (uses < instead of <=)
    intervals.sort()
    merged = [intervals[0]]
    for start, end in intervals[1:]:
        prev_start, prev_end = merged[-1]
        if start < prev_end:
            merged[-1] = (prev_start, end)
        else:
            merged.append((start, end))
    return merged


def subtract_interval(
    intervals: list[tuple[int, int]],
    remove: tuple[int, int],
) -> list[tuple[int, int]]:
    # BUG: fails to merge first and mishandles splitting an interval in two
    r_start, r_end = remove
    result: list[tuple[int, int]] = []
    for start, end in intervals:
        if end <= r_start or start >= r_end:
            result.append((start, end))
        elif start < r_start:
            result.append((start, r_start))
        elif end > r_end:
            result.append((r_end, end))
    return result
