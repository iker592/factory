"""Tests for CLI commands."""

from __future__ import annotations

from pathlib import Path

import pytest

from training.cli import build_dataset_command, main


def test_build_dataset_command_success(
    tmp_dir: Path,
    mock_runs_log: Path,
    mock_transcripts_dir: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Test build-dataset command."""
    import argparse

    output_dir = tmp_dir / "output"

    args = argparse.Namespace(
        runs_log=str(mock_runs_log),
        transcripts_dir=str(mock_transcripts_dir),
        output_dir=str(output_dir),
        type="sft",
    )

    exit_code = build_dataset_command(args)
    assert exit_code == 0

    # Check output
    assert (output_dir / "sft_dataset.jsonl").exists()


def test_build_dataset_command_missing_file(
    tmp_dir: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Test build-dataset with missing files."""
    import argparse

    args = argparse.Namespace(
        runs_log=str(tmp_dir / "nonexistent.jsonl"),
        transcripts_dir=str(tmp_dir / "transcripts"),
        output_dir=str(tmp_dir / "output"),
        type="sft",
    )

    exit_code = build_dataset_command(args)
    assert exit_code == 1


def test_cli_version(capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch) -> None:
    """Test --version flag."""
    import sys

    monkeypatch.setattr(sys, "argv", ["factory-train", "--version"])

    try:
        main()
    except SystemExit as e:
        assert e.code == 0

    captured = capsys.readouterr()
    assert "factory-train" in captured.out
    assert "0.1.0" in captured.out


def test_cli_no_command(
    capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    """Test CLI with no command."""
    import sys

    monkeypatch.setattr(sys, "argv", ["factory-train"])

    exit_code = main()
    assert exit_code == 1

    captured = capsys.readouterr()
    assert "Command" in captured.out or "usage" in captured.out
