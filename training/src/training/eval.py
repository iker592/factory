"""Evaluation: run factory fixtures with candidate checkpoint vs current, compare pass rates."""

from __future__ import annotations

import json
import tempfile
from pathlib import Path
from typing import Any


def run_fixture_task(  # noqa: ARG001
    task_path: Path,
    repo_path: Path,
    model_endpoint: str,
    model_name: str,
    adapter_path: Path | None = None,
) -> dict[str, Any]:
    """
    Run a single fixture task with a model (optionally with adapter).

    Args:
        task_path: Path to task markdown
        repo_path: Path to target repository
        model_endpoint: OpenAI-compatible endpoint URL
        model_name: Model name for endpoint
        adapter_path: Optional LoRA adapter path

    Returns:
        Result dict with passed status
    """
    # For now, this is a placeholder
    # Real implementation would:
    # 1. Load model + adapter
    # 2. Run factory task with the model
    # 3. Return pass/fail status

    result = {
        "task": str(task_path),
        "model": model_name,
        "adapter": str(adapter_path) if adapter_path else None,
        "passed": False,
        "attempts": 0,
    }

    return result


def evaluate_checkpoint(
    checkpoint_dir: Path,
    fixtures_dir: Path,
    baseline: str = "current",
    output_dir: Path | None = None,
) -> dict[str, Any]:
    """
    Evaluate a checkpoint against factory fixtures.

    Args:
        checkpoint_dir: Path to checkpoint/adapter
        fixtures_dir: Path to fixtures directory
        baseline: "current" or "none"
        output_dir: Output directory for results

    Returns:
        Evaluation results dict
    """
    if output_dir is None:
        output_dir = Path(tempfile.mkdtemp(prefix="factory-eval-"))
    output_dir.mkdir(parents=True, exist_ok=True)

    # Find all fixture tasks
    task_files = list(fixtures_dir.rglob("*.md"))
    if not task_files:
        raise ValueError(f"No fixture tasks found in {fixtures_dir}")

    print(f"Found {len(task_files)} fixture tasks")

    # Run evaluation (placeholder)
    candidate_passed = 0
    baseline_passed = 0
    task_results: list[dict[str, Any]] = []

    for task_path in task_files:
        print(f"Evaluating {task_path.name}...")

        # Run with candidate checkpoint (placeholder)
        candidate_result = {
            "task": str(task_path),
            "passed": False,  # Placeholder
        }
        task_results.append({"candidate": candidate_result})

        if candidate_result["passed"]:
            candidate_passed += 1

    # Compute pass rates
    candidate_pass_rate = candidate_passed / len(task_files) if len(task_files) > 0 else 0.0

    # Promotion decision
    promote = candidate_pass_rate > 0.5  # Placeholder threshold

    results = {
        "checkpoint": str(checkpoint_dir),
        "fixtures_dir": str(fixtures_dir),
        "baseline": baseline,
        "total_tasks": len(task_files),
        "candidate_passed": candidate_passed,
        "baseline_passed": baseline_passed,
        "candidate_pass_rate": candidate_pass_rate,
        "promote": promote,
        "tasks": task_results,
    }

    # Save results
    results_file = output_dir / "eval_results.json"
    with results_file.open("w") as f:
        json.dump(results, f, indent=2)

    print("\n=== Evaluation Results ===")
    print(f"Candidate: {candidate_passed}/{len(task_files)} passed ({candidate_pass_rate:.1%})")
    print(f"Promote: {'✅ YES' if promote else '❌ NO'}")
    print(f"Results saved to {results_file}")

    return results


def should_promote(eval_results: dict[str, Any]) -> bool:
    """
    Promotion gate: only promote if candidate beats current per role.

    Args:
        eval_results: Evaluation results dict

    Returns:
        True if candidate should be promoted
    """
    # Simple rule: promote if pass rate improved
    # Real implementation would check per-role performance
    promote = eval_results.get("promote", False)
    return bool(promote)
