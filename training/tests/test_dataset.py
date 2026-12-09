"""Tests for dataset building pipeline."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from training.dataset import (
    OpusProvenanceError,
    build_dataset,
    check_opus_provenance,
    is_golden_run,
    load_run_logs,
)
from training.types import Message


def test_load_run_logs(mock_runs_log: Path) -> None:
    """Test loading run logs."""
    logs = load_run_logs(mock_runs_log)
    assert len(logs) == 3
    assert logs[0]["taskId"] == "task1-add"
    assert logs[1]["taskId"] == "task2-multiply"
    assert logs[2]["taskId"] == "task3-fail"


def test_is_golden_run() -> None:
    """Test golden run detection."""
    from training.types import RunLog

    golden: RunLog = {
        "taskId": "task1",
        "model": "gpt-4o-mini",
        "attempts": 1,
        "passed": True,
        "failureTypes": [],
        "durationMs": 1234,
    }
    assert is_golden_run(golden) is True

    not_passed: RunLog = {**golden, "passed": False}
    assert is_golden_run(not_passed) is False

    has_failures: RunLog = {**golden, "failureTypes": ["test"]}
    assert is_golden_run(has_failures) is False


def test_opus_provenance_check() -> None:
    """Test Opus provenance detection."""
    # Clean messages
    messages: list[Message] = [
        {"role": "user", "content": "task", "provenance": None},
        {"role": "assistant", "content": "code", "provenance": "gpt-4o-mini"},
    ]
    check_opus_provenance(messages)  # Should not raise

    # Opus provenance (should fail)
    opus_messages: list[Message] = [
        {"role": "user", "content": "task", "provenance": None},
        {"role": "assistant", "content": "code", "provenance": "claude-opus-5.5"},
    ]
    with pytest.raises(OpusProvenanceError):
        check_opus_provenance(opus_messages)

    # Coordinator provenance (should fail)
    coordinator_messages: list[Message] = [
        {"role": "user", "content": "task", "provenance": None},
        {"role": "assistant", "content": "code", "provenance": "coordinator"},
    ]
    with pytest.raises(OpusProvenanceError):
        check_opus_provenance(coordinator_messages)


def test_build_sft_dataset(
    tmp_dir: Path,
    mock_runs_log: Path,
    mock_transcripts_dir: Path,
) -> None:
    """Test SFT dataset building."""
    output_dir = tmp_dir / "output"

    count = build_dataset(
        runs_log_path=mock_runs_log,
        transcripts_dir=mock_transcripts_dir,
        output_dir=output_dir,
        dataset_type="sft",
    )

    # Should build 2 examples (task1 and task2 are golden + reviewer approved)
    assert count == 2

    # Check dataset file
    dataset_file = output_dir / "sft_dataset.jsonl"
    assert dataset_file.exists()

    examples = []
    with dataset_file.open("r") as f:
        for line in f:
            examples.append(json.loads(line))

    assert len(examples) == 2
    assert "task" in examples[0]
    assert "messages" in examples[0]
    assert "final_code" in examples[0]


def test_build_grpo_dataset(
    tmp_dir: Path,
    mock_runs_log: Path,
    mock_transcripts_dir: Path,
) -> None:
    """Test GRPO dataset building."""
    output_dir = tmp_dir / "output"

    count = build_dataset(
        runs_log_path=mock_runs_log,
        transcripts_dir=mock_transcripts_dir,
        output_dir=output_dir,
        dataset_type="grpo",
    )

    assert count == 2

    dataset_file = output_dir / "grpo_dataset.jsonl"
    assert dataset_file.exists()

    examples = []
    with dataset_file.open("r") as f:
        for line in f:
            examples.append(json.loads(line))

    assert len(examples) == 2
    assert "task" in examples[0]
    assert "repo_snapshot" in examples[0]
    assert "target_file" in examples[0]


def test_opus_provenance_blocks_dataset(
    tmp_dir: Path,
    mock_transcripts_dir: Path,
) -> None:
    """Test that Opus provenance blocks dataset building."""
    # Create a run log with an Opus trace
    runs_log = tmp_dir / "runs.jsonl"
    with runs_log.open("w") as f:
        f.write(
            json.dumps(
                {
                    "taskId": "task-opus",
                    "model": "claude-opus",
                    "attempts": 1,
                    "passed": True,
                    "failureTypes": [],
                    "durationMs": 1234,
                }
            )
            + "\n"
        )

    # Create transcript with Opus provenance
    transcript = {
        "runId": "run-opus",
        "taskId": "task-opus",
        "model": "claude-opus-5.5",
        "repoSnapshot": "xyz",
        "targetFile": "src/file.ts",
        "reviewerApproved": True,
        "messages": [
            {"role": "user", "content": "task", "provenance": None},
            {"role": "assistant", "content": "code", "provenance": "claude-opus-5.5"},
        ],
        "checks": [],
    }

    with (mock_transcripts_dir / "task-opus.json").open("w") as f:
        json.dump(transcript, f)

    output_dir = tmp_dir / "output"

    # Should raise OpusProvenanceError
    with pytest.raises(OpusProvenanceError):
        build_dataset(
            runs_log_path=runs_log,
            transcripts_dir=mock_transcripts_dir,
            output_dir=output_dir,
            dataset_type="sft",
        )
