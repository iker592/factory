"""Command-line interface for factory training pipeline."""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

from training import __version__


def build_dataset_command(args: argparse.Namespace) -> int:
    """Build dataset from factory run logs."""
    from training.dataset import build_dataset  # noqa: PLC0415

    runs_log = Path(args.runs_log)
    transcripts_dir = Path(args.transcripts_dir)
    output_dir = Path(args.output_dir)

    if not runs_log.exists():
        print(f"Error: runs log not found: {runs_log}", file=sys.stderr)
        return 1

    if not transcripts_dir.exists():
        print(f"Error: transcripts directory not found: {transcripts_dir}", file=sys.stderr)
        return 1

    try:
        count = build_dataset(
            runs_log_path=runs_log,
            transcripts_dir=transcripts_dir,
            output_dir=output_dir,
            dataset_type=args.type,
        )
        print(f"✅ Built {count} examples")
        return 0
    except Exception as e:
        print(f"❌ Error: {e}", file=sys.stderr)
        return 1


def launch_command(args: argparse.Namespace) -> int:
    """Launch HF Jobs training run."""
    from training.launcher import LaunchOptions, launch_hf_job  # noqa: PLC0415

    options = LaunchOptions(
        model=args.model,
        dataset=args.dataset,
        flavor=args.flavor,
        timeout=args.timeout,
        name=args.name,
        confirm=args.confirm,
        push_repo=args.push_repo,
        sft_steps=args.sft_steps,
        grpo_steps=args.grpo_steps,
    )
    result = launch_hf_job(options)

    if result["status"] == "launched" or result["status"] == "dry_run":
        return 0
    return 1


def eval_command(args: argparse.Namespace) -> int:
    """Evaluate checkpoint against fixtures."""
    from training.eval import evaluate_checkpoint  # noqa: PLC0415

    checkpoint_dir = Path(args.checkpoint)
    fixtures_dir = Path(args.fixtures)

    if not checkpoint_dir.exists():
        print(f"Error: checkpoint not found: {checkpoint_dir}", file=sys.stderr)
        return 1

    if not fixtures_dir.exists():
        print(f"Error: fixtures not found: {fixtures_dir}", file=sys.stderr)
        return 1

    # Promotion threshold for checkpoint evaluation
    pass_rate_threshold = 0.5

    try:
        results = evaluate_checkpoint(
            checkpoint_dir=checkpoint_dir,
            fixtures_dir=fixtures_dir,
            model_endpoint="http://localhost:8080/v1",
            model_name="default",
        )
        return 0 if results.get("pass_rate", 0) > pass_rate_threshold else 1
    except Exception as e:
        print(f"❌ Error: {e}", file=sys.stderr)
        return 1


def main() -> int:
    """Main CLI entry point."""
    parser = argparse.ArgumentParser(
        prog="factory-train",
        description="Factory training pipeline: trace->dataset, rewards, SFT+GRPO on HF Jobs",
    )
    parser.add_argument("--version", action="version", version=f"%(prog)s {__version__}")

    subparsers = parser.add_subparsers(dest="command", help="Command")

    # build-dataset command
    dataset_parser = subparsers.add_parser(
        "build-dataset",
        help="Build dataset from factory run logs",
    )
    dataset_parser.add_argument(
        "--runs-log",
        required=True,
        help="Path to runs.jsonl",
    )
    dataset_parser.add_argument(
        "--transcripts-dir",
        required=True,
        help="Directory containing transcript JSONs",
    )
    dataset_parser.add_argument(
        "--output-dir",
        required=True,
        help="Output directory for dataset",
    )
    dataset_parser.add_argument(
        "--type",
        choices=["sft", "grpo"],
        default="sft",
        help="Dataset type (default: sft)",
    )

    # launch command
    launch_parser = subparsers.add_parser(
        "launch",
        help="Launch HF Jobs training run",
    )
    launch_parser.add_argument(
        "--model",
        required=True,
        help="Model identifier (e.g., Qwen/Qwen2.5-Coder-7B-Instruct)",
    )
    launch_parser.add_argument(
        "--dataset",
        required=True,
        help="Dataset identifier (e.g., iker592/factory-sft-v1)",
    )
    launch_parser.add_argument(
        "--flavor",
        default="a10g-small",
        choices=["a10g-small", "rtx-pro-6000", "h200", "2x h200"],
        help="GPU flavor (default: a10g-small)",
    )
    launch_parser.add_argument(
        "--timeout",
        default="90m",
        help="Timeout (default: 90m)",
    )
    launch_parser.add_argument(
        "--name",
        help="Job name (auto-generated if not provided)",
    )
    launch_parser.add_argument(
        "--confirm",
        action="store_true",
        help="Confirm launch (default: dry-run)",
    )
    launch_parser.add_argument(
        "--push-repo",
        help="Push adapter to HF repo (private)",
    )
    launch_parser.add_argument(
        "--sft-steps",
        type=int,
        default=100,
        help="SFT training steps (default: 100)",
    )
    launch_parser.add_argument(
        "--grpo-steps",
        type=int,
        default=500,
        help="GRPO training steps (default: 500)",
    )

    # eval command
    eval_parser = subparsers.add_parser(
        "eval",
        help="Evaluate checkpoint against fixtures",
    )
    eval_parser.add_argument(
        "--checkpoint",
        required=True,
        help="Path to checkpoint/adapter",
    )
    eval_parser.add_argument(
        "--fixtures",
        required=True,
        help="Path to fixtures directory",
    )
    eval_parser.add_argument(
        "--baseline",
        default="current",
        help="Baseline model (default: current)",
    )
    eval_parser.add_argument(
        "--output",
        help="Output directory for results",
    )

    args = parser.parse_args()

    if args.command == "build-dataset":
        return build_dataset_command(args)
    if args.command == "launch":
        return launch_command(args)
    if args.command == "eval":
        return eval_command(args)
    parser.print_help()
    return 1


if __name__ == "__main__":
    sys.exit(main())
