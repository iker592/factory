"""Pytest configuration and shared fixtures."""

from __future__ import annotations

import json
import tempfile
from pathlib import Path
from typing import Any

import pytest


@pytest.fixture
def tmp_dir() -> Any:
    """Create a temporary directory for tests."""
    with tempfile.TemporaryDirectory() as tmpdir:
        yield Path(tmpdir)


@pytest.fixture
def mock_runs_log(tmp_dir: Path) -> Path:
    """Create a mock runs.jsonl file."""
    runs_log = tmp_dir / "runs.jsonl"

    runs = [
        {
            "taskId": "task1-add",
            "model": "gpt-4o-mini",
            "attempts": 1,
            "passed": True,
            "failureTypes": [],
            "durationMs": 1234,
        },
        {
            "taskId": "task2-multiply",
            "model": "gpt-4o-mini",
            "attempts": 2,
            "passed": True,
            "failureTypes": [],
            "durationMs": 2345,
        },
        {
            "taskId": "task3-fail",
            "model": "gpt-4o-mini",
            "attempts": 3,
            "passed": False,
            "failureTypes": ["test"],
            "durationMs": 5678,
        },
    ]

    with runs_log.open("w") as f:
        for run in runs:
            f.write(json.dumps(run) + "\n")

    return runs_log


@pytest.fixture
def mock_transcripts_dir(tmp_dir: Path) -> Path:
    """Create mock transcript files."""
    transcripts_dir = tmp_dir / "transcripts"
    transcripts_dir.mkdir()

    # Golden transcript 1
    transcript1 = {
        "runId": "run1",
        "taskId": "task1-add",
        "model": "gpt-4o-mini",
        "repoSnapshot": "abc123",
        "targetFile": "src/calculator.ts",
        "reviewerApproved": True,
        "messages": [
            {
                "role": "user",
                "content": "Implement the add function",
                "provenance": None,
            },
            {
                "role": "assistant",
                "content": "function add(a: number, b: number) { return a + b; }",
                "provenance": "gpt-4o-mini",
            },
        ],
        "checks": [
            {"name": "typecheck", "passed": True, "output": ""},
            {"name": "lint", "passed": True, "output": ""},
            {"name": "test", "passed": True, "output": ""},
        ],
    }

    # Golden transcript 2
    transcript2 = {
        "runId": "run2",
        "taskId": "task2-multiply",
        "model": "gpt-4o-mini",
        "repoSnapshot": "def456",
        "targetFile": "src/calculator.ts",
        "reviewerApproved": True,
        "messages": [
            {
                "role": "user",
                "content": "Implement multiply",
                "provenance": None,
            },
            {
                "role": "assistant",
                "content": "function multiply(a: number, b: number) { return a * b; }",
                "provenance": "gpt-4o-mini",
            },
        ],
        "checks": [
            {"name": "typecheck", "passed": True, "output": ""},
            {"name": "lint", "passed": True, "output": ""},
            {"name": "test", "passed": True, "output": ""},
        ],
    }

    # Failed transcript (not reviewer approved)
    transcript3 = {
        "runId": "run3",
        "taskId": "task3-fail",
        "model": "gpt-4o-mini",
        "repoSnapshot": "ghi789",
        "targetFile": "src/calculator.ts",
        "reviewerApproved": False,
        "messages": [
            {
                "role": "user",
                "content": "Implement divide",
                "provenance": None,
            },
            {
                "role": "assistant",
                "content": "function divide(a: number, b: number) { return a / b; }",
                "provenance": "gpt-4o-mini",
            },
        ],
        "checks": [
            {"name": "test", "passed": False, "output": "Test failed"},
        ],
    }

    with (transcripts_dir / "task1-add.json").open("w") as f:
        json.dump(transcript1, f)

    with (transcripts_dir / "task2-multiply.json").open("w") as f:
        json.dump(transcript2, f)

    with (transcripts_dir / "task3-fail.json").open("w") as f:
        json.dump(transcript3, f)

    return transcripts_dir


@pytest.fixture
def mock_repo(tmp_dir: Path) -> Path:
    """Create a mock repository for testing rewards."""
    repo = tmp_dir / "repo"
    repo.mkdir()

    # Create a simple TypeScript project
    (repo / "package.json").write_text(
        json.dumps(
            {
                "name": "test-repo",
                "scripts": {
                    "typecheck": "tsc --noEmit",
                    "lint": "echo 'Lint passed'",
                    "test": "echo 'Tests passed'",
                },
            }
        )
    )

    (repo / "tsconfig.json").write_text(
        json.dumps(
            {
                "compilerOptions": {
                    "target": "es6",
                    "module": "commonjs",
                    "strict": True,
                }
            }
        )
    )

    # Create source file
    src_dir = repo / "src"
    src_dir.mkdir()
    (src_dir / "calculator.ts").write_text(
        "export function add(a: number, b: number): number { return a + b; }"
    )

    return repo
