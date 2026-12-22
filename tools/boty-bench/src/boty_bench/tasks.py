"""Task discovery, workspace staging, and deterministic `verify.sh` execution."""

from __future__ import annotations

import shutil
import subprocess
from dataclasses import dataclass
from pathlib import Path

MAX_VERIFY_OUTPUT_CHARS = 8_192


@dataclass(frozen=True)
class BenchTask:
    task_id: str
    task_dir: Path
    prompt_path: Path
    verify_script: Path
    workspace_dir: Path

    def read_prompt(self) -> str:
        return self.prompt_path.read_text(encoding="utf-8")


@dataclass(frozen=True)
class VerifyResult:
    passed: bool
    exit_code: int
    output: str


def default_tasks_dir() -> Path:
    """Locate the bundled `tools/boty-bench/tasks/` directory."""
    # Source layout: tools/boty-bench/src/boty_bench/tasks.py -> ../../../tasks
    here = Path(__file__).resolve()
    candidate = here.parents[2] / "tasks"
    if candidate.is_dir():
        return candidate
    cwd_candidate = Path.cwd() / "tasks"
    if cwd_candidate.is_dir():
        return cwd_candidate
    return candidate


def discover_tasks(
    tasks_dir: Path | None = None,
    selected: list[str] | None = None,
) -> list[BenchTask]:
    """Discover self-contained tasks under `tasks_dir`, optionally filtered by task IDs."""
    root = tasks_dir if tasks_dir is not None else default_tasks_dir()
    if not root.is_dir():
        raise FileNotFoundError(f"Tasks directory not found: {root}")

    found: dict[str, BenchTask] = {}
    for entry in sorted(root.iterdir()):
        if not entry.is_dir() or entry.name.startswith("."):
            continue
        prompt_path = entry / "task.md"
        verify_script = entry / "verify.sh"
        workspace_dir = entry / "workspace"
        if prompt_path.is_file() and verify_script.is_file() and workspace_dir.is_dir():
            found[entry.name] = BenchTask(
                task_id=entry.name,
                task_dir=entry,
                prompt_path=prompt_path,
                verify_script=verify_script,
                workspace_dir=workspace_dir,
            )

    if not selected or selected == ["all"]:
        return list(found.values())

    tasks: list[BenchTask] = []
    missing: list[str] = []
    for task_id in selected:
        if task_id in found:
            tasks.append(found[task_id])
        else:
            missing.append(task_id)

    if missing:
        available = ", ".join(sorted(found.keys()))
        raise ValueError(f"Unknown task(s): {', '.join(missing)}. Available tasks: {available}")
    return tasks


def stage_workspace(task: BenchTask, dest_dir: Path) -> Path:
    """Copy a task's pristine workspace into an isolated working directory."""
    if dest_dir.exists():
        shutil.rmtree(dest_dir)
    shutil.copytree(task.workspace_dir, dest_dir)
    return dest_dir


def run_verify(task: BenchTask, workdir: Path, timeout_s: int = 60) -> VerifyResult:
    """Run a task's deterministic `verify.sh` against `workdir` (exit 0 == pass)."""
    try:
        proc = subprocess.run(
            ["bash", str(task.verify_script.resolve())],
            cwd=str(workdir),
            capture_output=True,
            text=True,
            timeout=timeout_s,
            check=False,
        )
        combined = proc.stdout
        if proc.stderr:
            combined = f"{combined}\n{proc.stderr}" if combined else proc.stderr
        if len(combined) > MAX_VERIFY_OUTPUT_CHARS:
            combined = combined[:MAX_VERIFY_OUTPUT_CHARS] + "\n...[truncated]"
        return VerifyResult(
            passed=(proc.returncode == 0),
            exit_code=proc.returncode,
            output=combined.strip(),
        )
    except subprocess.TimeoutExpired as exc:
        out = ""
        if exc.stdout:
            out += (
                exc.stdout.decode("utf-8", errors="replace")
                if isinstance(exc.stdout, bytes)
                else str(exc.stdout)
            )
        if exc.stderr:
            out += "\n" + (
                exc.stderr.decode("utf-8", errors="replace")
                if isinstance(exc.stderr, bytes)
                else str(exc.stderr)
            )
        return VerifyResult(
            passed=False,
            exit_code=124,
            output=f"verify.sh timed out after {timeout_s}s\n{out}".strip(),
        )
