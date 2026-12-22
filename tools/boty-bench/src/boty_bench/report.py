"""Machine-readable JSON (`results.json`) and Markdown (`report.md`) reporting."""

from __future__ import annotations

import json
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from boty_bench.runners import BenchmarkSummary, TaskRunResult


@dataclass
class HarnessAggregate:
    harness: str
    tasks_total: int
    tasks_run: int
    tasks_passed: int
    tasks_skipped_budget: int
    pass_rate: float
    total_wall_clock_ms: float
    avg_wall_clock_ms: float
    avg_startup_ms: float
    total_turns: int
    avg_turns: float
    total_input_tokens: int
    total_cached_tokens: int
    total_output_tokens: int
    total_cost_usd: float

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def compute_aggregates(summary: BenchmarkSummary) -> dict[str, HarnessAggregate]:
    """Compute per-harness aggregate metrics."""
    aggregates: dict[str, HarnessAggregate] = {}
    for harness in summary.harnesses:
        rows = [r for r in summary.results if r.harness == harness]
        executed = [r for r in rows if r.status not in ("skipped_budget", "dry_run")]
        skipped = [r for r in rows if r.status == "skipped_budget"]
        passed = [r for r in executed if r.passed]

        n_exec = len(executed)
        total_wall = sum(r.wall_clock_ms for r in executed)
        total_startup = sum(r.startup_ms for r in executed)
        total_turns = sum(r.turns for r in executed)
        total_in = sum(r.input_tokens for r in executed)
        total_cached = sum(r.cached_tokens for r in executed)
        total_out = sum(r.output_tokens for r in executed)
        total_cost = sum(r.cost_usd for r in executed)

        aggregates[harness] = HarnessAggregate(
            harness=harness,
            tasks_total=len(rows),
            tasks_run=n_exec,
            tasks_passed=len(passed),
            tasks_skipped_budget=len(skipped),
            pass_rate=(len(passed) / n_exec) if n_exec > 0 else 0.0,
            total_wall_clock_ms=round(total_wall, 2),
            avg_wall_clock_ms=round(total_wall / n_exec, 2) if n_exec > 0 else 0.0,
            avg_startup_ms=round(total_startup / n_exec, 2) if n_exec > 0 else 0.0,
            total_turns=total_turns,
            avg_turns=round(total_turns / n_exec, 2) if n_exec > 0 else 0.0,
            total_input_tokens=total_in,
            total_cached_tokens=total_cached,
            total_output_tokens=total_out,
            total_cost_usd=round(total_cost, 8),
        )
    return aggregates


def build_json_report(summary: BenchmarkSummary) -> dict[str, Any]:
    """Build the serializable `results.json` payload."""
    aggregates = compute_aggregates(summary)
    return {
        "schema_version": "1.0",
        "generated_at": datetime.now(tz=timezone.utc).isoformat(),
        "model": summary.model,
        "api_base": summary.api_base,
        "temperature": summary.temperature,
        "max_total_usd": summary.max_total_usd,
        "total_spent_usd": round(summary.total_spent_usd, 8),
        "budget_exhausted": summary.budget_exhausted,
        "dry_run": summary.dry_run,
        "mock": summary.mock,
        "harnesses": summary.harnesses,
        "task_ids": summary.task_ids,
        "aggregates": {k: v.to_dict() for k, v in aggregates.items()},
        "results": [r.to_dict() for r in summary.results],
    }


def _fmt_cell(res: TaskRunResult | None) -> str:
    if res is None:
        return "—"
    if res.status == "skipped_budget":
        return "SKIPPED (budget)"
    if res.status == "dry_run":
        return "DRY-RUN"
    badge = "PASS" if res.passed else "FAIL"
    return f"{badge} ({res.wall_clock_ms:.0f}ms, {res.turns}t, ${res.cost_usd:.5f})"


def build_markdown_report(summary: BenchmarkSummary) -> str:
    """Render a clean side-by-side Markdown comparison table (`report.md`)."""
    aggregates = compute_aggregates(summary)
    harnesses = summary.harnesses

    mode_label = "dry-run" if summary.dry_run else ("mock" if summary.mock else "live")
    lines: list[str] = [
        "# BOTY-2 Benchmark Report",
        "",
        f"- **Model:** `{summary.model}`",
        f"- **Endpoint:** `{summary.api_base}`",
        f"- **Temperature:** `{summary.temperature}`",
        f"- **Spend:** `${summary.total_spent_usd:.6f}` / `${summary.max_total_usd:.2f}`"
        + (" (**budget cap reached**)" if summary.budget_exhausted else ""),
        f"- **Mode:** `{mode_label}`",
        "",
        "## Aggregate Comparison",
        "",
    ]

    header = "| Metric | " + " | ".join(f"`{h}`" for h in harnesses) + " |"
    sep = "| --- | " + " | ".join("---:" for _ in harnesses) + " |"
    lines.extend([header, sep])

    metric_rows: list[tuple[str, list[str]]] = [
        (
            "Pass Rate",
            [
                f"{aggregates[h].pass_rate * 100:.1f}% "
                f"({aggregates[h].tasks_passed}/{aggregates[h].tasks_run})"
                for h in harnesses
            ],
        ),
        (
            "Skipped (Budget)",
            [str(aggregates[h].tasks_skipped_budget) for h in harnesses],
        ),
        (
            "Avg Wall-Clock (ms)",
            [f"{aggregates[h].avg_wall_clock_ms:.1f}" for h in harnesses],
        ),
        (
            "Total Wall-Clock (ms)",
            [f"{aggregates[h].total_wall_clock_ms:.1f}" for h in harnesses],
        ),
        (
            "Avg Startup (ms)",
            [f"{aggregates[h].avg_startup_ms:.1f}" for h in harnesses],
        ),
        (
            "Avg Turns",
            [f"{aggregates[h].avg_turns:.2f}" for h in harnesses],
        ),
        (
            "Input Tokens",
            [f"{aggregates[h].total_input_tokens:,}" for h in harnesses],
        ),
        (
            "Cached Tokens",
            [f"{aggregates[h].total_cached_tokens:,}" for h in harnesses],
        ),
        (
            "Output Tokens",
            [f"{aggregates[h].total_output_tokens:,}" for h in harnesses],
        ),
        (
            "Total Cost (USD)",
            [f"${aggregates[h].total_cost_usd:.6f}" for h in harnesses],
        ),
    ]

    for label, values in metric_rows:
        lines.append(f"| {label} | " + " | ".join(values) + " |")

    lines.extend(["", "## Per-Task Results", ""])
    task_header = "| Task | " + " | ".join(f"`{h}`" for h in harnesses) + " |"
    task_sep = "| --- | " + " | ".join("---" for _ in harnesses) + " |"
    lines.extend([task_header, task_sep])

    by_pair = {(r.task_id, r.harness): r for r in summary.results}
    for task_id in summary.task_ids:
        cells = [_fmt_cell(by_pair.get((task_id, h))) for h in harnesses]
        lines.append(f"| `{task_id}` | " + " | ".join(cells) + " |")

    lines.append("")
    return "\n".join(lines)


def write_reports(summary: BenchmarkSummary, output_dir: Path) -> tuple[Path, Path]:
    """Write `results.json` and `report.md` into `output_dir`."""
    output_dir.mkdir(parents=True, exist_ok=True)
    json_path = output_dir / "results.json"
    md_path = output_dir / "report.md"

    json_payload = build_json_report(summary)
    json_path.write_text(json.dumps(json_payload, indent=2) + "\n", encoding="utf-8")
    md_path.write_text(build_markdown_report(summary), encoding="utf-8")
    return json_path, md_path
