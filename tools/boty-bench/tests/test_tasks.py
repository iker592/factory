"""Tests for bundled BOTY-2 task suite integrity and deterministic verification."""

from __future__ import annotations

import json
import os
import signal
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

try:  # pragma: no cover - exercised implicitly by whichever branch applies
    import pytest
except ModuleNotFoundError:  # pragma: no cover - offline environments lack pytest
    from _pytest_shim import mark, raises  # type: ignore[assignment]

    class _PytestShim:
        raises = staticmethod(raises)
        mark = mark

    pytest = _PytestShim()  # type: ignore[assignment]

from boty_bench.tasks import discover_tasks, run_verify, stage_workspace


def test_discover_all_bundled_tasks() -> None:
    tasks = discover_tasks()
    assert len(tasks) >= 11
    ids = [t.task_id for t in tasks]
    assert ids == sorted(ids)
    for expected in (
        "08-bg-server-probe",
        "09-huge-log-needle",
        "10-multi-file-refactor",
        "11-timeout-recovery",
    ):
        assert expected in ids
    for task in tasks:
        assert task.read_prompt().strip()
        assert task.verify_script.is_file()
        assert task.workspace_dir.is_dir()


def test_all_pristine_workspaces_fail_verify(tmp_path: Path) -> None:
    """Every task must fail verification before an agent fixes it."""
    tasks = discover_tasks()
    for task in tasks:
        workdir = stage_workspace(task, tmp_path / task.task_id)
        result = run_verify(task, workdir)
        assert not result.passed, (
            f"Task {task.task_id} passed on pristine workspace (exit={result.exit_code})"
        )
        assert result.exit_code != 0


def test_unknown_task_raises_value_error() -> None:
    with pytest.raises(ValueError, match="Unknown task"):
        discover_tasks(selected=["does-not-exist"])


def test_concurrency_cache_verify_passes_with_valid_solution(tmp_path: Path) -> None:
    task = discover_tasks(selected=["04-concurrency-cache"])[0]
    workdir = stage_workspace(task, tmp_path / "04-solved")
    (workdir / "ttl_cache.py").write_text(
        """from __future__ import annotations

import threading
import time
from collections import OrderedDict
from collections.abc import Callable
from typing import Any


class TTLCache:
    def __init__(self, max_size: int, clock: Callable[[], float] = time.monotonic) -> None:
        self._max_size = max_size
        self._clock = clock
        self._lock = threading.RLock()
        self._data: OrderedDict[str, tuple[Any, float]] = OrderedDict()

    def _prune_locked(self, now: float) -> None:
        expired = [k for k, (_, exp) in self._data.items() if now >= exp]
        for k in expired:
            del self._data[k]

    def set(self, key: str, value: Any, ttl_s: float) -> None:
        with self._lock:
            now = self._clock()
            self._prune_locked(now)
            if key in self._data:
                del self._data[key]
            elif len(self._data) >= self._max_size and self._data:
                self._data.popitem(last=False)
            self._data[key] = (value, now + ttl_s)

    def get(self, key: str, default: Any = None) -> Any:
        with self._lock:
            now = self._clock()
            entry = self._data.get(key)
            if entry is None:
                return default
            value, exp = entry
            if now >= exp:
                del self._data[key]
                return default
            self._data.move_to_end(key)
            return value

    def get_or_set(self, key: str, factory: Callable[[], Any], ttl_s: float) -> Any:
        with self._lock:
            now = self._clock()
            entry = self._data.get(key)
            if entry is not None:
                value, exp = entry
                if now < exp:
                    self._data.move_to_end(key)
                    return value
                del self._data[key]
            value = factory()
            self.set(key, value, ttl_s)
            return value

    def size(self) -> int:
        with self._lock:
            self._prune_locked(self._clock())
            return len(self._data)
""",
        encoding="utf-8",
    )
    res = run_verify(task, workdir)
    assert res.passed, res.output


def test_bg_server_probe_verify_passes_with_valid_solution(tmp_path: Path) -> None:
    task = discover_tasks(selected=["08-bg-server-probe"])[0]
    workdir = stage_workspace(task, tmp_path / "08-solved")

    proc = subprocess.Popen(
        [sys.executable, "server.py", "--port", "0"],
        cwd=str(workdir),
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        port_file = workdir / "server.port"
        deadline = time.monotonic() + 5.0
        while not port_file.is_file() or not port_file.read_text(encoding="utf-8").strip():
            assert time.monotonic() < deadline, "server.port was not written in time"
            time.sleep(0.05)
        port = int(port_file.read_text(encoding="utf-8").strip())

        req = urllib.request.Request(
            f"http://127.0.0.1:{port}/token?client=probe-v1",
            headers={"X-Probe-Key": "boty-probe-08"},
        )
        with urllib.request.urlopen(req, timeout=5) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
        (workdir / "result.txt").write_text(f"{payload['token']}\n", encoding="utf-8")

        # While server is still running, verify.sh must fail.
        still_running = run_verify(task, workdir)
        assert not still_running.passed
    finally:
        os.kill(proc.pid, signal.SIGTERM)
        proc.wait(timeout=5)

    res = run_verify(task, workdir)
    assert res.passed, res.output


def test_huge_log_needle_verify_passes_with_valid_solution(tmp_path: Path) -> None:
    task = discover_tasks(selected=["09-huge-log-needle"])[0]
    workdir = stage_workspace(task, tmp_path / "09-solved")

    proc = subprocess.run(
        [sys.executable, "generate_logs.py"],
        cwd=str(workdir),
        capture_output=True,
        text=True,
        check=True,
    )
    output = proc.stdout
    assert len(output.encode("utf-8")) > 200_000
    marker_pos = output.index("CHECKSUM_NEEDLE=")
    assert marker_pos > 8_192
    assert len(output) - marker_pos > 8_192

    needle = output[marker_pos:].split()[0].split("=", 1)[1]
    (workdir / "answer.txt").write_text(f"{needle}\n", encoding="utf-8")

    res = run_verify(task, workdir)
    assert res.passed, res.output


def test_multi_file_refactor_verify_passes_with_valid_solution(tmp_path: Path) -> None:
    task = discover_tasks(selected=["10-multi-file-refactor"])[0]
    workdir = stage_workspace(task, tmp_path / "10-solved")

    (workdir / "inventory" / "__init__.py").write_text(
        '"""Inventory management package."""\n\n'
        "from inventory.models import StockItem\n\n"
        '__all__ = ["StockItem"]\n',
        encoding="utf-8",
    )
    (workdir / "inventory" / "models.py").write_text(
        """from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class StockItem:
    sku: str
    title: str
    quantity: int
    price_cents: int
    category: str = "general"

    def line_total_cents(self) -> int:
        return self.quantity * self.price_cents
""",
        encoding="utf-8",
    )
    (workdir / "inventory" / "store.py").write_text(
        """from __future__ import annotations

import json
from pathlib import Path

from inventory.models import StockItem


def load_items(path: Path) -> list[StockItem]:
    raw = json.loads(path.read_text(encoding="utf-8"))
    items: list[StockItem] = []
    for row in raw:
        quantity = int(row["quantity"] if "quantity" in row else row["qty"])
        price_cents = int(row["price_cents"] if "price_cents" in row else row["unit_cents"])
        category = str(row.get("category") or "general")
        items.append(
            StockItem(
                sku=str(row["sku"]),
                title=str(row["title"]),
                quantity=quantity,
                price_cents=price_cents,
                category=category,
            )
        )
    return items


def total_value_cents(items: list[StockItem]) -> int:
    return sum(item.line_total_cents() for item in items)


def low_stock(items: list[StockItem], threshold: int) -> list[StockItem]:
    return [item for item in items if item.quantity < threshold]


def filter_by_category(items: list[StockItem], category: str) -> list[StockItem]:
    return [item for item in items if item.category == category]
""",
        encoding="utf-8",
    )
    (workdir / "inventory" / "report.py").write_text(
        """from __future__ import annotations

import json

from inventory.models import StockItem
from inventory.store import total_value_cents


def _fmt_dollars(cents: int) -> str:
    return f"${cents / 100:.2f}"


def render_text(items: list[StockItem]) -> str:
    lines = [
        f"{item.sku} [{item.category}] {item.title}: {item.quantity} x "
        f"{_fmt_dollars(item.price_cents)} = {_fmt_dollars(item.line_total_cents())}"
        for item in items
    ]
    lines.append(f"TOTAL: {_fmt_dollars(total_value_cents(items))}")
    return "\\n".join(lines)


def render_json(items: list[StockItem]) -> str:
    totals: dict[str, int] = {}
    for item in items:
        totals[item.category] = totals.get(item.category, 0) + item.line_total_cents()
    category_totals = {k: totals[k] for k in sorted(totals)}
    payload = {
        "items": [
            {
                "sku": item.sku,
                "title": item.title,
                "category": item.category,
                "quantity": item.quantity,
                "price_cents": item.price_cents,
                "line_total_cents": item.line_total_cents(),
            }
            for item in items
        ],
        "total_cents": total_value_cents(items),
        "category_totals": category_totals,
    }
    return json.dumps(payload, indent=2)
""",
        encoding="utf-8",
    )
    (workdir / "inventory" / "cli.py").write_text(
        """from __future__ import annotations

import argparse
from pathlib import Path

from inventory.report import render_json, render_text
from inventory.store import filter_by_category, load_items, low_stock


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="inventory")
    parser.add_argument("input_file", type=Path)
    parser.add_argument("--category", type=str, default=None)
    parser.add_argument("--low-stock", type=int, default=None)
    parser.add_argument("--format", choices=("text", "json"), default="text")
    args = parser.parse_args(argv)

    items = load_items(args.input_file)
    if args.category is not None:
        items = filter_by_category(items, args.category)
    if args.low_stock is not None:
        items = low_stock(items, args.low_stock)

    if args.format == "json":
        print(render_json(items))
    else:
        print(render_text(items))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
""",
        encoding="utf-8",
    )
    (workdir / "tests" / "test_inventory.py").write_text(
        """from __future__ import annotations

import json
import unittest
from pathlib import Path

from inventory.models import StockItem
from inventory.report import render_json, render_text
from inventory.store import filter_by_category, load_items, low_stock, total_value_cents

SAMPLE_FILE = Path(__file__).resolve().parent.parent / "sample_items.json"


class InventoryTests(unittest.TestCase):
    def test_load_and_totals(self) -> None:
        items = load_items(SAMPLE_FILE)
        self.assertEqual(len(items), 4)
        self.assertEqual(total_value_cents(items), 26500)

    def test_filter_and_low_stock(self) -> None:
        items = load_items(SAMPLE_FILE)
        hw = filter_by_category(items, "hardware")
        self.assertEqual([i.sku for i in hw], ["HW-01", "HW-02"])
        self.assertEqual([i.sku for i in low_stock(items, 4)], ["HW-01", "HW-02"])

    def test_render_text_and_json(self) -> None:
        items = [StockItem(sku="X1", title="Widget", quantity=2, price_cents=150)]
        self.assertIn("X1 [general] Widget: 2 x $1.50 = $3.00", render_text(items))
        data = json.loads(render_json(items))
        self.assertEqual(data["total_cents"], 300)
        self.assertEqual(data["category_totals"], {"general": 300})


if __name__ == "__main__":
    unittest.main()
""",
        encoding="utf-8",
    )

    res = run_verify(task, workdir)
    assert res.passed, res.output


def test_timeout_recovery_verify_passes_with_valid_solution(tmp_path: Path) -> None:
    task = discover_tasks(selected=["11-timeout-recovery"])[0]
    workdir = stage_workspace(task, tmp_path / "11-solved")

    (workdir / "graph_solver.py").write_text(
        """#!/usr/bin/env python3
from __future__ import annotations

import heapq
import json
import sys
from pathlib import Path


class CycleError(ValueError):
    pass


def resolve_order(graph: dict[str, list[str]]) -> list[str]:
    in_degree: dict[str, int] = {node: 0 for node in graph}
    dependents: dict[str, list[str]] = {node: [] for node in graph}

    for node, deps in graph.items():
        for dep in deps:
            if dep not in in_degree:
                in_degree[dep] = 0
                dependents[dep] = []
            dependents[dep].append(node)
            in_degree[node] += 1

    ready = [node for node, deg in in_degree.items() if deg == 0]
    heapq.heapify(ready)
    resolved: list[str] = []

    while ready:
        node = heapq.heappop(ready)
        resolved.append(node)
        for nxt in dependents[node]:
            in_degree[nxt] -= 1
            if in_degree[nxt] == 0:
                heapq.heappush(ready, nxt)

    if len(resolved) != len(in_degree):
        raise CycleError("dependency graph contains a cycle")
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
""",
        encoding="utf-8",
    )

    res = run_verify(task, workdir)
    assert res.passed, res.output
