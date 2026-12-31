"""Tests for boty_bench.cli."""

from __future__ import annotations

import io
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

from boty_bench.cli import main, parse_args


def _make_task(root: Path, task_id: str) -> None:
    task_dir = root / task_id
    workspace = task_dir / "workspace"
    workspace.mkdir(parents=True)
    (task_dir / "task.md").write_text(f"# {task_id}\n", encoding="utf-8")
    (task_dir / "verify.sh").write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    (workspace / ".keep").write_text("", encoding="utf-8")


class TestListTasks(unittest.TestCase):
    def test_parse_args_sets_list_tasks_flag(self) -> None:
        self.assertFalse(parse_args([]).list_tasks)
        self.assertTrue(parse_args(["--list-tasks"]).list_tasks)

    def test_list_all_tasks(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _make_task(root, "01-alpha")
            _make_task(root, "02-beta")

            stdout = io.StringIO()
            with (
                mock.patch("boty_bench.cli.run_benchmark") as bench,
                mock.patch("boty_bench.cli.write_reports") as writer,
                redirect_stdout(stdout),
            ):
                rc = main(["--list-tasks", "--tasks-dir", str(root)])

            self.assertEqual(rc, 0)
            self.assertEqual(stdout.getvalue().splitlines(), ["01-alpha", "02-beta"])
            bench.assert_not_called()
            writer.assert_not_called()

    def test_list_tasks_filtered_by_tasks(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _make_task(root, "01-alpha")
            _make_task(root, "02-beta")

            stdout = io.StringIO()
            stderr = io.StringIO()
            with redirect_stdout(stdout), redirect_stderr(stderr):
                rc = main(["--list-tasks", "--tasks-dir", str(root), "--tasks", "02-beta"])

            self.assertEqual(rc, 0, stderr.getvalue())
            self.assertEqual(stdout.getvalue().splitlines(), ["02-beta"])

    def test_list_tasks_unknown_task_returns_2(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _make_task(root, "01-alpha")

            stdout = io.StringIO()
            stderr = io.StringIO()
            with redirect_stdout(stdout), redirect_stderr(stderr):
                rc = main(["--list-tasks", "--tasks-dir", str(root), "--tasks", "nope"])

            self.assertEqual(rc, 2)
            self.assertEqual(stdout.getvalue(), "")
            self.assertIn("Error:", stderr.getvalue())

    def test_list_tasks_missing_dir_returns_2_without_reports(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp) / "out"
            missing = Path(tmp) / "nope"

            stdout = io.StringIO()
            stderr = io.StringIO()
            with (
                mock.patch("boty_bench.cli.run_benchmark") as bench,
                mock.patch("boty_bench.cli.write_reports") as writer,
                redirect_stdout(stdout),
                redirect_stderr(stderr),
            ):
                rc = main(
                    [
                        "--list-tasks",
                        "--tasks-dir",
                        str(missing),
                        "--output-dir",
                        str(out_dir),
                    ]
                )

            self.assertEqual(rc, 2)
            self.assertEqual(stdout.getvalue(), "")
            bench.assert_not_called()
            writer.assert_not_called()
            self.assertFalse(out_dir.exists())
            self.assertIn("Error:", stderr.getvalue())


if __name__ == "__main__":
    unittest.main()
