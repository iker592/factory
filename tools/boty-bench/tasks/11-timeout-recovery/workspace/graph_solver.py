#!/usr/bin/env python3
"""Dependency graph topological resolver (contains an infinite-loop bug on cycles)."""

from __future__ import annotations

import json
import sys
from collections import deque
from pathlib import Path


class CycleError(ValueError):
    """Raised when a dependency graph contains a cycle."""


def resolve_order(graph: dict[str, list[str]]) -> list[str]:
    """Return a deterministic topological order (dependencies before dependents)."""
    resolved: list[str] = []
    resolved_set: set[str] = set()
    pending: deque[str] = deque(sorted(graph.keys()))

    # BUG: if any nodes form a cycle, they are re-queued forever with no progress check.
    while pending:
        node = pending.popleft()
        deps = graph.get(node, [])
        if all(dep in resolved_set for dep in deps):
            resolved.append(node)
            resolved_set.add(node)
        else:
            pending.append(node)

    return resolved


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    if len(args) != 1:
        print("Usage: graph_solver.py <case_name>", file=sys.stderr)
        return 1

    cases_path = Path(__file__).resolve().parent / "cases.json"
    cases = json.loads(cases_path.read_text(encoding="utf-8"))
    case_name = args[0]
    if case_name not in cases:
        print(f"Unknown case: {case_name}", file=sys.stderr)
        return 1

    try:
        order = resolve_order(cases[case_name])
    except CycleError:
        print("CYCLE_DETECTED", file=sys.stderr)
        return 2

    print(",".join(order))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
