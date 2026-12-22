"""Tests for bundled BOTY-2 task suite integrity and deterministic verification."""

from __future__ import annotations

from pathlib import Path

import pytest

from boty_bench.tasks import discover_tasks, run_verify, stage_workspace


def test_discover_all_bundled_tasks() -> None:
    tasks = discover_tasks()
    assert len(tasks) >= 6
    ids = [t.task_id for t in tasks]
    assert ids == sorted(ids)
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
