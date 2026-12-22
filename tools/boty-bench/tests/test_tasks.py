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
