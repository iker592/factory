"""CLI entrypoint for `boty-bench`."""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

from boty_bench import __version__
from boty_bench.mock_server import MockOpenAIServer
from boty_bench.pricing import (
    DEFAULT_API_BASE,
    DEFAULT_API_KEY_ENV,
    DEFAULT_MAX_TOTAL_USD,
    DEFAULT_MODEL,
)
from boty_bench.report import build_markdown_report, write_reports
from boty_bench.runners import ALL_HARNESSES, BenchConfig, run_benchmark
from boty_bench.tasks import discover_tasks


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="boty-bench",
        description="BOTY-2 head-to-head benchmark harness (boty-kernel vs Python ReAct baseline).",
    )
    parser.add_argument("--version", action="version", version=f"boty-bench {__version__}")
    parser.add_argument(
        "--api-base",
        default=DEFAULT_API_BASE,
        help=f"OpenAI-compatible API base URL (default: {DEFAULT_API_BASE})",
    )
    parser.add_argument(
        "--api-key-env",
        default=DEFAULT_API_KEY_ENV,
        help=f"Environment variable holding the API key (default: {DEFAULT_API_KEY_ENV})",
    )
    parser.add_argument(
        "--model",
        default=DEFAULT_MODEL,
        help=f"Model ID including optional :provider suffix (default: {DEFAULT_MODEL})",
    )
    parser.add_argument(
        "--boty-bin",
        default=None,
        help="Path to the boty-kernel binary (default: auto-detect target/release/boty-kernel)",
    )
    parser.add_argument(
        "--tasks",
        default="all",
        help="Comma-separated list of task IDs or 'all' (default: all)",
    )
    parser.add_argument(
        "--tasks-dir",
        type=Path,
        default=None,
        help="Override directory containing benchmark tasks",
    )
    parser.add_argument(
        "--list-tasks",
        action="store_true",
        help="List discovered benchmark task IDs and exit without running any harness",
    )
    parser.add_argument(
        "--max-total-usd",
        type=float,
        default=DEFAULT_MAX_TOTAL_USD,
        help=f"Hard cumulative USD spend cap across all runs (default: {DEFAULT_MAX_TOTAL_USD})",
    )
    parser.add_argument(
        "--max-turns",
        type=int,
        default=25,
        help="Maximum ReAct turns per task run (default: 25)",
    )
    parser.add_argument(
        "--timeout-s",
        type=int,
        default=120,
        help="Default bash tool timeout in seconds (default: 120)",
    )
    parser.add_argument(
        "--temperature",
        type=float,
        default=0.0,
        help="Sampling temperature passed to both harnesses (default: 0.0)",
    )
    parser.add_argument(
        "--harnesses",
        default=",".join(ALL_HARNESSES),
        help="Comma-separated harnesses to run: boty,baseline (default: boty,baseline)",
    )
    parser.add_argument(
        "--output-dir",
        type=Path,
        default=Path("boty-bench-results"),
        help="Directory where results.json and report.md are written",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Plan the benchmark without launching harnesses or making API calls",
    )
    parser.add_argument(
        "--mock",
        action="store_true",
        help="Run against a local deterministic mock OpenAI SSE server ($0 spend)",
    )
    parser.add_argument(
        "--keep-sessions",
        action="store_true",
        help="Preserve per-run session transcripts and workspaces under <output-dir>/sessions/",
    )
    return parser.parse_args(argv)


def _parse_csv(raw: str) -> list[str]:
    return [part.strip() for part in raw.split(",") if part.strip()]


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)

    if args.max_total_usd < 0:
        print("Error: --max-total-usd must be >= 0", file=sys.stderr)
        return 2

    harnesses = tuple(_parse_csv(args.harnesses))
    invalid = [h for h in harnesses if h not in ALL_HARNESSES]
    if not harnesses or invalid:
        print(
            f"Error: invalid --harnesses value(s): {', '.join(invalid) or '(empty)'}. "
            f"Expected subset of: {', '.join(ALL_HARNESSES)}",
            file=sys.stderr,
        )
        return 2

    selected_tasks = _parse_csv(args.tasks)
    try:
        tasks = discover_tasks(tasks_dir=args.tasks_dir, selected=selected_tasks)
    except (FileNotFoundError, ValueError) as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 2

    if args.list_tasks:
        for task in tasks:
            print(task.task_id)
        return 0

    work_root = (args.output_dir / "sessions") if args.keep_sessions else None

    if args.mock and not args.dry_run:
        with MockOpenAIServer() as mock_srv:
            cfg = BenchConfig(
                api_base=mock_srv.base_url,
                api_key_env=args.api_key_env,
                model=args.model,
                boty_bin=args.boty_bin,
                max_total_usd=args.max_total_usd,
                max_turns=args.max_turns,
                timeout_s=args.timeout_s,
                temperature=args.temperature,
                harnesses=harnesses,
                dry_run=False,
                mock=True,
            )
            summary = run_benchmark(tasks, cfg, work_root=work_root)
    else:
        cfg = BenchConfig(
            api_base=args.api_base,
            api_key_env=args.api_key_env,
            model=args.model,
            boty_bin=args.boty_bin,
            max_total_usd=args.max_total_usd,
            max_turns=args.max_turns,
            timeout_s=args.timeout_s,
            temperature=args.temperature,
            harnesses=harnesses,
            dry_run=args.dry_run,
        )
        summary = run_benchmark(tasks, cfg, work_root=work_root)

    json_path, md_path = write_reports(summary, args.output_dir)
    print(build_markdown_report(summary))
    print(f"Wrote {json_path} and {md_path}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
