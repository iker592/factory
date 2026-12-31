"""End-to-end offline tests for head-to-head benchmarking, budget cap, and reporting."""

from __future__ import annotations

import json
import os
import stat
import sys
from pathlib import Path
from typing import Any

import pytest

from boty_bench.cli import main as cli_main
from boty_bench.mock_server import MockOpenAIServer, MockTurnResponse
from boty_bench.report import build_json_report, build_markdown_report, write_reports
from boty_bench.runners import BenchConfig, resolve_boty_bin, run_benchmark
from boty_bench.tasks import BenchTask

# Env vars that would make a `boty-kernel` subprocess spawned by these tests
# export synthetic spans into the live run trace of the pod running pytest.
TRACE_ENV_VARS = (
    "BOTY_TRACE_ID",
    "BOTY_RUN_ID",
    "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
    "OTEL_EXPORTER_OTLP_ENDPOINT",
)


@pytest.fixture(autouse=True)
def _no_live_trace_export(monkeypatch: pytest.MonkeyPatch) -> None:
    """Never let a test subprocess inherit the pod's live trace configuration."""
    for name in TRACE_ENV_VARS:
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("BOTY_TRACE_ENABLED", "false")


def _make_synthetic_task(root: Path, task_id: str, marker: str) -> BenchTask:
    task_dir = root / task_id
    ws = task_dir / "workspace"
    ws.mkdir(parents=True)
    (ws / "answer.txt").write_text("WRONG\n", encoding="utf-8")
    prompt = task_dir / "task.md"
    prompt.write_text(f"Write '{marker}' to answer.txt.\n", encoding="utf-8")
    verify = task_dir / "verify.sh"
    verify.write_text(
        f"#!/usr/bin/env bash\nset -euo pipefail\ngrep -qx '{marker}' answer.txt\n",
        encoding="utf-8",
    )
    verify.chmod(verify.stat().st_mode | stat.S_IXUSR)
    return BenchTask(
        task_id=task_id,
        task_dir=task_dir,
        prompt_path=prompt,
        verify_script=verify,
        workspace_dir=ws,
    )


def _make_mock_boty_binary(path: Path) -> Path:
    """Create a mock `boty-kernel` executable honoring the exact CLI contract."""
    script = f"""#!{sys.executable}
import sys
from boty_bench.baseline import main
raise SystemExit(main(sys.argv[1:]))
"""
    path.write_text(script, encoding="utf-8")
    path.chmod(path.stat().st_mode | stat.S_IXUSR)
    return path


def test_head_to_head_scoring_metrics_and_reports(tmp_path: Path) -> None:
    tasks_root = tmp_path / "tasks"
    t_pass = _make_synthetic_task(tasks_root, "task-pass", "SOLVED_OK")
    t_fail = _make_synthetic_task(tasks_root, "task-fail", "UNSOLVED_TARGET")
    mock_boty = _make_mock_boty_binary(tmp_path / "mock-boty-kernel")

    def responder(body: dict[str, Any], call_index: int) -> MockTurnResponse:
        messages = body["messages"]
        has_tool = any(m.get("role") == "tool" for m in messages)
        user_prompt = next((m.get("content", "") for m in messages if m.get("role") == "user"), "")
        if not has_tool:
            cmd = (
                "printf 'SOLVED_OK\\n' > answer.txt"
                if "SOLVED_OK" in user_prompt
                else "printf 'STILL_WRONG\\n' > answer.txt"
            )
            return MockTurnResponse(
                tool_calls=[
                    {
                        "id": f"c_{call_index}",
                        "type": "function",
                        "function": {"name": "bash", "arguments": json.dumps({"command": cmd})},
                    }
                ],
                prompt_tokens=2_000,
                cached_tokens=500,
                completion_tokens=250,
            )
        return MockTurnResponse(
            content="Done.",
            prompt_tokens=2_500,
            cached_tokens=1_500,
            completion_tokens=100,
        )

    with MockOpenAIServer(responder=responder) as srv:
        cfg = BenchConfig(
            api_base=srv.base_url,
            model="Qwen/Qwen4-35B-A3B:primeintellect",
            boty_bin=str(mock_boty),
            max_total_usd=5.0,
            max_turns=5,
        )
        summary = run_benchmark([t_pass, t_fail], cfg)

    assert not summary.budget_exhausted
    assert len(summary.results) == 4  # 2 tasks x 2 harnesses
    by_pair = {(r.task_id, r.harness): r for r in summary.results}

    for harness in ("boty", "baseline"):
        r_ok = by_pair[("task-pass", harness)]
        r_bad = by_pair[("task-fail", harness)]
        assert r_ok.passed is True
        assert r_ok.verify_exit_code == 0
        assert r_bad.passed is False
        assert r_bad.verify_exit_code != 0
        assert r_ok.wall_clock_ms > 0
        assert r_ok.startup_ms > 0
        assert r_ok.turns == 2
        assert r_ok.input_tokens == 4_500
        assert r_ok.cached_tokens == 2_000
        assert r_ok.output_tokens == 350
        assert r_ok.cost_usd > 0

    out_dir = tmp_path / "out"
    json_path, md_path = write_reports(summary, out_dir)
    assert json_path.is_file()
    assert md_path.is_file()

    payload = json.loads(json_path.read_text(encoding="utf-8"))
    assert payload == {**build_json_report(summary), "generated_at": payload["generated_at"]}
    assert payload["aggregates"]["boty"]["pass_rate"] == 0.5
    assert payload["aggregates"]["baseline"]["pass_rate"] == 0.5

    md = md_path.read_text(encoding="utf-8")
    assert md == build_markdown_report(summary)
    assert "| `boty` | `baseline` |" in md
    assert "| `task-pass` |" in md
    assert "PASS (" in md
    assert "FAIL (" in md


def test_hard_max_total_usd_cap_aborts_subsequent_tasks(tmp_path: Path) -> None:
    tasks_root = tmp_path / "tasks"
    t1 = _make_synthetic_task(tasks_root, "t1", "A")
    t2 = _make_synthetic_task(tasks_root, "t2", "B")
    mock_boty = _make_mock_boty_binary(tmp_path / "mock-boty-kernel")

    # Each single-turn response costs:
    # 1_000_000 uncached input * $0.06/M + 1_000_000 output * $0.36/M = $0.42
    def expensive_responder(_body: dict[str, Any], _idx: int) -> MockTurnResponse:
        return MockTurnResponse(
            content="Expensive turn.",
            prompt_tokens=1_000_000,
            cached_tokens=0,
            completion_tokens=1_000_000,
        )

    with MockOpenAIServer(responder=expensive_responder) as srv:
        cfg = BenchConfig(
            api_base=srv.base_url,
            model="Qwen/Qwen4-35B-A3B:primeintellect",
            boty_bin=str(mock_boty),
            max_total_usd=0.30,  # First run costs $0.42 -> remaining 3 runs MUST be skipped
            max_turns=3,
        )
        summary = run_benchmark([t1, t2], cfg)
        assert len(srv.requests) == 1

    assert summary.budget_exhausted is True
    assert summary.total_spent_usd >= 0.30
    executed = [r for r in summary.results if r.status != "skipped_budget"]
    skipped = [r for r in summary.results if r.status == "skipped_budget"]
    assert len(executed) == 1
    assert len(skipped) == 3
    for sk in skipped:
        assert sk.stop_reason == "max_total_usd"
        assert sk.cost_usd == 0.0

    md = build_markdown_report(summary)
    assert "budget cap reached" in md
    assert "SKIPPED (budget)" in md


def test_cli_dry_run_and_mock_mode(tmp_path: Path) -> None:
    dry_out = tmp_path / "dry-out"
    rc_dry = cli_main(
        [
            "--tasks",
            "01-py-interval-merge",
            "--dry-run",
            "--output-dir",
            str(dry_out),
        ]
    )
    assert rc_dry == 0
    dry_json = json.loads((dry_out / "results.json").read_text(encoding="utf-8"))
    assert dry_json["dry_run"] is True
    assert dry_json["total_spent_usd"] == 0.0
    assert len(dry_json["results"]) == 2

    mock_boty = _make_mock_boty_binary(tmp_path / "mock-boty-kernel")
    mock_out = tmp_path / "mock-out"
    rc_mock = cli_main(
        [
            "--tasks",
            "01-py-interval-merge",
            "--mock",
            "--keep-sessions",
            "--boty-bin",
            str(mock_boty),
            "--output-dir",
            str(mock_out),
        ]
    )
    assert rc_mock == 0
    mock_json = json.loads((mock_out / "results.json").read_text(encoding="utf-8"))
    assert mock_json["dry_run"] is False
    assert mock_json["mock"] is True
    assert len(mock_json["results"]) == 2
    assert all(r["turns"] == 2 for r in mock_json["results"])
    for h in ("boty", "baseline"):
        sess_dir = mock_out / "sessions" / f"01-py-interval-merge__{h}" / "session"
        assert (sess_dir / "transcript.json").is_file()
        assert (sess_dir / ".state" / "meta.json").is_file()


def test_real_boty_kernel_if_present(tmp_path: Path) -> None:
    """When `boty-kernel` is built locally, run a real head-to-head against the mock SSE server."""
    boty_bin = resolve_boty_bin()
    if not (Path(boty_bin).is_file() and os.access(boty_bin, os.X_OK)):
        return  # Skip silently when Rust binary is not built (e.g. Python-only CI job)

    tasks_root = tmp_path / "tasks"
    task = _make_synthetic_task(tasks_root, "real-boty-check", "RUST_AND_PY_OK")

    def responder(body: dict[str, Any], call_index: int) -> MockTurnResponse:
        has_tool = any(m.get("role") == "tool" for m in body["messages"])
        if not has_tool:
            return MockTurnResponse(
                tool_calls=[
                    {
                        "id": f"call_real_{call_index}",
                        "type": "function",
                        "function": {
                            "name": "bash",
                            "arguments": json.dumps(
                                {"command": "printf 'RUST_AND_PY_OK\\n' > answer.txt"}
                            ),
                        },
                    }
                ],
                prompt_tokens=1_500,
                cached_tokens=300,
                completion_tokens=120,
            )
        return MockTurnResponse(
            content="Fixed answer.txt.",
            prompt_tokens=1_800,
            cached_tokens=1_200,
            completion_tokens=60,
        )

    with MockOpenAIServer(responder=responder) as srv:
        cfg = BenchConfig(
            api_base=srv.base_url,
            model="Qwen/Qwen4-35B-A3B:primeintellect",
            boty_bin=boty_bin,
            max_total_usd=5.0,
            max_turns=5,
        )
        summary = run_benchmark([task], cfg)

    assert len(summary.results) == 2
    for res in summary.results:
        assert res.passed is True, res
        assert res.turns == 2
        assert res.wall_clock_ms > 0
        assert res.startup_ms > 0
        assert res.cost_usd > 0


def test_temperature_is_forwarded_to_both_harnesses(tmp_path: Path) -> None:
    tasks_root = tmp_path / "tasks"
    task = _make_synthetic_task(tasks_root, "temp-check", "TEMP_OK")
    mock_boty = _make_mock_boty_binary(tmp_path / "mock-boty-kernel")

    seen_temperatures: list[Any] = []

    def responder(body: dict[str, Any], _call_index: int) -> MockTurnResponse:
        seen_temperatures.append(body.get("temperature"))
        return MockTurnResponse(content="Done.", prompt_tokens=100, completion_tokens=10)

    with MockOpenAIServer(responder=responder) as srv:
        cfg = BenchConfig(
            api_base=srv.base_url,
            model="Qwen/Qwen4-35B-A3B:primeintellect",
            boty_bin=str(mock_boty),
            max_total_usd=5.0,
            max_turns=3,
        )
        summary = run_benchmark([task], cfg)
        assert summary.temperature == 0.0
        assert seen_temperatures == [0.0, 0.0]

    seen_temperatures.clear()
    with MockOpenAIServer(responder=responder) as srv:
        cfg = BenchConfig(
            api_base=srv.base_url,
            model="Qwen/Qwen4-35B-A3B:primeintellect",
            boty_bin=str(mock_boty),
            max_total_usd=5.0,
            max_turns=3,
            temperature=0.25,
        )
        summary = run_benchmark([task], cfg)
        assert summary.temperature == 0.25
        assert seen_temperatures == [0.25, 0.25]
