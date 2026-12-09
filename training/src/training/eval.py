"""Evaluation: run factory fixtures with candidate checkpoint vs current, compare pass rates."""

from __future__ import annotations

import tempfile
from pathlib import Path
from typing import Any


def run_fixture_task(
    task_path: Path,
    _repo_path: Path,
    _model_endpoint: str,
    _model_name: str,
    _adapter_path: Path | None = None,
) -> dict[str, Any]:
    """Run a single fixture task with the given model/adapter.

    Args:
        task_path: Path to the task JSON file (fixture).
        _repo_path: Path to the repo under test (not used in stub).
        _model_endpoint: Model endpoint URL (not used in stub).
        _model_name: Model name (not used in stub).
        _adapter_path: Path to adapter checkpoint if using LoRA (not used in stub).

    Returns:
        dict with task result: passed, output, etc.

    For now returns a dummy result - in reality would:
    1. Load fixture task
    2. Run model inference
    3. Return pass/fail status
    """
    # For now, return a dummy result
    # In reality, would run model inference with the fixture task
    return {
        "task": str(task_path),
        "model": _model_name,
        "adapter": str(_adapter_path) if _adapter_path else None,
        "passed": False,
        "attempts": 0,
    }


def evaluate_checkpoint(
    checkpoint_dir: Path,
    fixtures_dir: Path,
    model_endpoint: str,
    model_name: str,
) -> dict[str, Any]:
    """Evaluate a training checkpoint against factory fixtures.

    Args:
        checkpoint_dir: Directory containing the trained checkpoint/adapter.
        fixtures_dir: Directory containing fixture tasks.
        model_endpoint: Model endpoint URL.
        model_name: Base model name.

    Returns:
        dict with evaluation results: pass rate, task results, etc.
    """
    adapter_path = checkpoint_dir / "adapter_model"
    if not adapter_path.exists():
        adapter_path = checkpoint_dir

    task_files = list(fixtures_dir.glob("*.json"))
    if not task_files:
        msg = f"No fixture tasks found in {fixtures_dir}"
        raise ValueError(msg)

    results = []
    with tempfile.TemporaryDirectory() as repo_tmp:
        repo_path = Path(repo_tmp)
        for task_file in task_files:
            result = run_fixture_task(
                task_path=task_file,
                _repo_path=repo_path,
                _model_endpoint=model_endpoint,
                _model_name=model_name,
                _adapter_path=adapter_path,
            )
            results.append(result)

    passed = sum(1 for r in results if r["passed"])
    total = len(results)
    pass_rate = passed / total if total > 0 else 0.0

    return {
        "checkpoint": str(checkpoint_dir),
        "fixtures": str(fixtures_dir),
        "total_tasks": total,
        "passed": passed,
        "failed": total - passed,
        "pass_rate": pass_rate,
        "results": results,
    }


def compare_checkpoints(
    baseline_dir: Path,
    candidate_dir: Path,
    fixtures_dir: Path,
    model_endpoint: str,
    model_name: str,
) -> dict[str, Any]:
    """Compare baseline vs candidate checkpoint on fixtures.

    Args:
        baseline_dir: Baseline checkpoint directory.
        candidate_dir: Candidate checkpoint directory.
        fixtures_dir: Fixtures directory.
        model_endpoint: Model endpoint URL.
        model_name: Base model name.

    Returns:
        dict with comparison results.
    """
    baseline_results = evaluate_checkpoint(
        baseline_dir,
        fixtures_dir,
        model_endpoint,
        model_name,
    )

    candidate_results = evaluate_checkpoint(
        candidate_dir,
        fixtures_dir,
        model_endpoint,
        model_name,
    )

    improvement = candidate_results["pass_rate"] - baseline_results["pass_rate"]

    return {
        "baseline": baseline_results,
        "candidate": candidate_results,
        "improvement": improvement,
        "summary": (
            f"Candidate improved by {improvement:+.2%} "
            f"({candidate_results['passed']}/{candidate_results['total_tasks']} vs "
            f"{baseline_results['passed']}/{baseline_results['total_tasks']})"
        ),
    }
