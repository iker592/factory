"""Head-to-head benchmark runner for `boty` and `baseline` with hard spend cap."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

from boty_bench.pricing import (
    DEFAULT_API_BASE,
    DEFAULT_API_KEY_ENV,
    DEFAULT_MAX_TOTAL_USD,
    DEFAULT_MODEL,
    TokenUsage,
    calculate_cost_usd,
)
from boty_bench.tasks import BenchTask, run_verify, stage_workspace

HARNESS_BOTY = "boty"
HARNESS_BASELINE = "baseline"
ALL_HARNESSES = (HARNESS_BOTY, HARNESS_BASELINE)


@dataclass
class BenchConfig:
    api_base: str = DEFAULT_API_BASE
    api_key_env: str = DEFAULT_API_KEY_ENV
    model: str = DEFAULT_MODEL
    boty_bin: str | None = None
    max_total_usd: float = DEFAULT_MAX_TOTAL_USD
    max_turns: int = 25
    timeout_s: int = 120
    temperature: float | None = 0.0
    harnesses: tuple[str, ...] = ALL_HARNESSES
    dry_run: bool = False
    mock: bool = False
    verify_timeout_s: int = 60
    task_timeout_s: int = 600


@dataclass
class TaskRunResult:
    task_id: str
    harness: str
    passed: bool
    verify_exit_code: int
    verify_output: str
    wall_clock_ms: float
    startup_ms: float
    turns: int
    input_tokens: int
    cached_tokens: int
    output_tokens: int
    cost_usd: float
    status: str
    stop_reason: str | None = None
    error: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class BenchmarkSummary:
    model: str
    api_base: str
    max_total_usd: float
    total_spent_usd: float
    budget_exhausted: bool
    dry_run: bool
    mock: bool
    harnesses: list[str]
    task_ids: list[str]
    results: list[TaskRunResult]
    temperature: float | None = 0.0


REPO_ROOT_DEPTH = 4


def resolve_boty_bin(explicit: str | None = None) -> str:
    """Resolve the `boty-kernel` binary path."""
    if explicit:
        return explicit

    here = Path(__file__).resolve()
    repo_root = here.parents[REPO_ROOT_DEPTH] if len(here.parents) > REPO_ROOT_DEPTH else Path.cwd()
    candidates = [
        repo_root / "target" / "release" / "boty-kernel",
        repo_root / "target" / "debug" / "boty-kernel",
        Path.cwd() / "target" / "release" / "boty-kernel",
        Path.cwd() / "target" / "debug" / "boty-kernel",
    ]
    for cand in candidates:
        if cand.is_file() and os.access(cand, os.X_OK):
            return str(cand)

    found = shutil.which("boty-kernel")
    if found:
        return found
    return str(candidates[0])


def measure_startup_ms(cmd: list[str], env: dict[str, str] | None = None) -> float:
    """Measure process spawn + CLI initialization latency in milliseconds."""
    started = time.perf_counter()
    subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        env=env,
        timeout=30,
        check=False,
    )
    return (time.perf_counter() - started) * 1000.0


def _harness_version_cmd(harness: str, boty_bin: str) -> list[str]:
    if harness == HARNESS_BOTY:
        return [boty_bin, "--version"]
    return [sys.executable, "-m", "boty_bench.baseline", "--version"]


def _harness_run_cmd(
    *,
    harness: str,
    boty_bin: str,
    session_dir: Path,
    workdir: Path,
    config_path: Path,
    task_path: Path,
) -> list[str]:
    base = [boty_bin] if harness == HARNESS_BOTY else [sys.executable, "-m", "boty_bench.baseline"]
    return [
        *base,
        "run",
        "--session",
        str(session_dir),
        "--workdir",
        str(workdir),
        "--config",
        str(config_path),
        "--task",
        str(task_path),
    ]


def _read_session_meta(session_dir: Path, model: str) -> tuple[dict[str, Any], float]:
    meta_path = session_dir / ".state" / "meta.json"
    if not meta_path.is_file():
        return {}, 0.0
    data = json.loads(meta_path.read_text(encoding="utf-8"))
    usage = TokenUsage(
        input_tokens=int(data.get("total_input_tokens") or 0),
        cached_tokens=int(data.get("total_cached_tokens") or 0),
        output_tokens=int(data.get("total_output_tokens") or 0),
    )
    computed_cost = calculate_cost_usd(model, usage)
    reported_cost = float(data.get("total_cost_usd") or 0.0)
    # Prefer our pinned hf-prices calculation when tokens were recorded, falling back to reported.
    cost_usd = (
        computed_cost
        if (usage.input_tokens or usage.output_tokens) and computed_cost > 0.0
        else reported_cost
    )
    return data, cost_usd


def run_single_task(
    *,
    task: BenchTask,
    harness: str,
    config: BenchConfig,
    boty_bin: str,
    remaining_budget_usd: float,
    run_root: Path,
) -> TaskRunResult:
    """Execute one (task, harness) pair in an isolated workspace and verify it."""
    if config.dry_run:
        return TaskRunResult(
            task_id=task.task_id,
            harness=harness,
            passed=False,
            verify_exit_code=-1,
            verify_output="dry-run: skipped execution",
            wall_clock_ms=0.0,
            startup_ms=0.0,
            turns=0,
            input_tokens=0,
            cached_tokens=0,
            output_tokens=0,
            cost_usd=0.0,
            status="dry_run",
            stop_reason="dry_run",
        )

    pair_dir = run_root / f"{task.task_id}__{harness}"
    workdir = stage_workspace(task, pair_dir / "workspace")
    session_dir = pair_dir / "session"
    session_dir.mkdir(parents=True, exist_ok=True)

    api_key = os.environ.get(config.api_key_env, "").strip() or None
    run_cfg: dict[str, Any] = {
        "base_url": config.api_base,
        "model": config.model,
        "api_mode": "chat_completions",
        "max_turns": config.max_turns,
        "max_cost_usd": max(0.0, remaining_budget_usd),
        "default_timeout_s": config.timeout_s,
    }
    if config.temperature is not None:
        run_cfg["temperature"] = config.temperature
    if api_key:
        run_cfg["api_key"] = api_key

    config_path = pair_dir / "run_config.json"
    config_path.write_text(json.dumps(run_cfg, indent=2), encoding="utf-8")

    env = os.environ.copy()
    if api_key:
        env["HF_TOKEN"] = api_key

    startup_ms = measure_startup_ms(_harness_version_cmd(harness, boty_bin), env=env)
    cmd = _harness_run_cmd(
        harness=harness,
        boty_bin=boty_bin,
        session_dir=session_dir,
        workdir=workdir,
        config_path=config_path,
        task_path=task.prompt_path.resolve(),
    )

    started = time.perf_counter()
    error_msg: str | None = None
    try:
        proc = subprocess.run(
            cmd,
            cwd=str(workdir),
            capture_output=True,
            text=True,
            env=env,
            timeout=config.task_timeout_s,
            check=False,
        )
        if proc.returncode != 0:
            stderr_tail = (proc.stderr or proc.stdout or "").strip()[-1000:]
            error_msg = f"harness exited with code {proc.returncode}: {stderr_tail}"
    except FileNotFoundError as exc:
        error_msg = f"harness binary not found: {exc}"
    except subprocess.TimeoutExpired:
        error_msg = f"harness timed out after {config.task_timeout_s}s"
    wall_clock_ms = (time.perf_counter() - started) * 1000.0

    meta, cost_usd = _read_session_meta(session_dir, config.model)
    verify = run_verify(task, workdir, timeout_s=config.verify_timeout_s)

    status = str(meta.get("status") or ("error" if error_msg else "completed"))
    if error_msg and status == "running":
        status = "error"

    return TaskRunResult(
        task_id=task.task_id,
        harness=harness,
        passed=verify.passed,
        verify_exit_code=verify.exit_code,
        verify_output=verify.output,
        wall_clock_ms=round(wall_clock_ms, 2),
        startup_ms=round(startup_ms, 2),
        turns=int(meta.get("turns") or 0),
        input_tokens=int(meta.get("total_input_tokens") or 0),
        cached_tokens=int(meta.get("total_cached_tokens") or 0),
        output_tokens=int(meta.get("total_output_tokens") or 0),
        cost_usd=cost_usd,
        status=status,
        stop_reason=meta.get("stop_reason"),
        error=error_msg,
    )


def run_benchmark(
    tasks: list[BenchTask],
    config: BenchConfig,
    work_root: Path | None = None,
) -> BenchmarkSummary:
    """Run all selected tasks across configured harnesses with a hard `--max-total-usd` cap."""
    boty_bin = resolve_boty_bin(config.boty_bin)
    results: list[TaskRunResult] = []
    total_spent_usd = 0.0
    budget_exhausted = False

    temp_ctx = tempfile.TemporaryDirectory(prefix="boty-bench-") if work_root is None else None
    run_root = Path(temp_ctx.name) if temp_ctx is not None else work_root
    assert run_root is not None
    run_root.mkdir(parents=True, exist_ok=True)

    try:
        for task in tasks:
            for harness in config.harnesses:
                if not config.dry_run and total_spent_usd >= config.max_total_usd:
                    budget_exhausted = True
                    results.append(
                        TaskRunResult(
                            task_id=task.task_id,
                            harness=harness,
                            passed=False,
                            verify_exit_code=-1,
                            verify_output="",
                            wall_clock_ms=0.0,
                            startup_ms=0.0,
                            turns=0,
                            input_tokens=0,
                            cached_tokens=0,
                            output_tokens=0,
                            cost_usd=0.0,
                            status="skipped_budget",
                            stop_reason="max_total_usd",
                            error=(
                                f"Skipped: cumulative spend ${total_spent_usd:.6f} "
                                f"reached cap ${config.max_total_usd:.6f}"
                            ),
                        )
                    )
                    continue

                remaining = max(0.0, config.max_total_usd - total_spent_usd)
                res = run_single_task(
                    task=task,
                    harness=harness,
                    config=config,
                    boty_bin=boty_bin,
                    remaining_budget_usd=remaining,
                    run_root=run_root,
                )
                results.append(res)
                total_spent_usd += res.cost_usd
                if not config.dry_run and total_spent_usd >= config.max_total_usd:
                    budget_exhausted = True
    finally:
        if temp_ctx is not None:
            temp_ctx.cleanup()

    return BenchmarkSummary(
        model=config.model,
        api_base=config.api_base,
        max_total_usd=config.max_total_usd,
        total_spent_usd=total_spent_usd,
        budget_exhausted=budget_exhausted,
        dry_run=config.dry_run,
        mock=config.mock,
        harnesses=list(config.harnesses),
        task_ids=[t.task_id for t in tasks],
        results=results,
        temperature=config.temperature,
    )
