"""Trace -> dataset pipeline: read factory run logs, filter golden runs, build SFT/GRPO datasets."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from training.types import GRPOPrompt, Message, RunLog, SFTExample, Transcript


class OpusProvenanceError(Exception):
    """Raised when an Opus/coordinator trace is found in training data."""


def load_run_logs(runs_log_path: Path) -> list[RunLog]:
    """Load all run logs from runs.jsonl."""
    logs: list[RunLog] = []
    with runs_log_path.open("r") as f:
        for raw_line in f:
            line = raw_line.strip()
            if line:
                logs.append(json.loads(line))
    return logs


def load_transcript(transcript_path: Path) -> Transcript:
    """Load a single transcript JSON."""
    with transcript_path.open("r") as f:
        data: Transcript = json.load(f)
        return data


def is_golden_run(run: RunLog) -> bool:
    """Check if a run is golden (all checks passed)."""
    return run["passed"] and len(run["failureTypes"]) == 0


def check_opus_provenance(messages: list[Message]) -> None:
    """Verify no Opus/coordinator/Claude-generated content (FAIL if found)."""
    opus_patterns = ["opus", "claude", "coordinator"]
    for msg in messages:
        provenance = msg.get("provenance")
        if provenance is None:
            continue
        provenance_lower = str(provenance).lower()
        if any(pattern in provenance_lower for pattern in opus_patterns):
            raise OpusProvenanceError(
                f"Found Opus/coordinator provenance in message: {provenance}. "
                "Opus traces must never enter training data."
            )


def build_sft_example(transcript: Transcript) -> SFTExample:
    """Convert a golden transcript into an SFT example."""
    # Check provenance first
    check_opus_provenance(transcript["messages"])

    # Extract task description from first user message
    task = ""
    for msg in transcript["messages"]:
        if msg["role"] == "user":
            task = msg["content"]
            break

    # Extract final code from last assistant message
    final_code = ""
    for msg in reversed(transcript["messages"]):
        if msg["role"] == "assistant":
            final_code = msg["content"]
            break

    return SFTExample(
        task=task,
        messages=transcript["messages"],
        final_code=final_code,
    )


def build_grpo_prompt(transcript: Transcript) -> GRPOPrompt:
    """Convert a transcript into a GRPO prompt (task + repo snapshot)."""
    # Check provenance first
    check_opus_provenance(transcript["messages"])

    # Extract task
    task = ""
    for msg in transcript["messages"]:
        if msg["role"] == "user":
            task = msg["content"]
            break

    # Extract repo snapshot reference (assume stored in transcript metadata)
    repo_snapshot = str(transcript.get("repoSnapshot", ""))
    target_file = str(transcript.get("targetFile", ""))

    return GRPOPrompt(
        task=task,
        repo_snapshot=repo_snapshot,
        target_file=target_file,
    )


def build_dataset(
    runs_log_path: Path,
    transcripts_dir: Path,
    output_dir: Path,
    dataset_type: str = "sft",
) -> int:
    """
    Build SFT or GRPO dataset from factory run logs and transcripts.

    Args:
        runs_log_path: Path to runs.jsonl
        transcripts_dir: Directory containing transcript JSONs
        output_dir: Output directory for dataset
        dataset_type: "sft" or "grpo"

    Returns:
        Number of examples built

    Raises:
        OpusProvenanceError: If any Opus/coordinator trace is found
    """
    output_dir.mkdir(parents=True, exist_ok=True)

    # Load run logs and filter golden runs
    run_logs = load_run_logs(runs_log_path)
    golden_runs = [log for log in run_logs if is_golden_run(log)]

    print(f"Found {len(run_logs)} total runs, {len(golden_runs)} golden runs")

    examples: list[dict[str, Any]] = []

    for run_log in golden_runs:
        # Find corresponding transcript
        transcript_path = transcripts_dir / f"{run_log['taskId']}.json"
        if not transcript_path.exists():
            print(f"Warning: transcript not found for {run_log['taskId']}")
            continue

        try:
            transcript = load_transcript(transcript_path)

            # Additional check: reviewer approval
            if not transcript.get("reviewerApproved", False):
                print(f"Skipping {run_log['taskId']}: reviewer not approved")
                continue

            if dataset_type == "sft":
                sft_example = build_sft_example(transcript)
                examples.append(
                    {
                        "task": sft_example.task,
                        "messages": sft_example.messages,
                        "final_code": sft_example.final_code,
                    }
                )
            else:  # grpo
                prompt = build_grpo_prompt(transcript)
                examples.append(
                    {
                        "task": prompt.task,
                        "repo_snapshot": prompt.repo_snapshot,
                        "target_file": prompt.target_file,
                    }
                )

        except OpusProvenanceError as e:
            print(f"ERROR: {e}")
            raise
        except Exception as e:
            print(f"Error processing {run_log['taskId']}: {e}")
            continue

    # Write dataset
    dataset_file = output_dir / f"{dataset_type}_dataset.jsonl"
    with dataset_file.open("w") as f:
        for example in examples:
            f.write(json.dumps(example, ensure_ascii=False) + "\n")

    print(f"Built {len(examples)} {dataset_type.upper()} examples -> {dataset_file}")
    return len(examples)
