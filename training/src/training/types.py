"""Type definitions for factory training pipeline."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Literal, TypedDict


class Message(TypedDict):
    """Chat message with provenance."""

    role: Literal["system", "user", "assistant"]
    content: str
    provenance: str | None  # Model/runtime that generated this message


class RunLog(TypedDict):
    """Factory run log entry (one line from runs.jsonl)."""

    taskId: str
    model: str
    attempts: int
    passed: bool
    failureTypes: list[str]
    durationMs: int


class Transcript(TypedDict):
    """Factory run transcript (one .json per run)."""

    runId: str
    taskId: str
    model: str
    messages: list[Message]
    checks: list[CheckResult]
    reviewerApproved: bool


class CheckResult(TypedDict):
    """Result of a deterministic check (typecheck, lint, test)."""

    name: str  # e.g., "typecheck", "lint", "test"
    passed: bool
    output: str


@dataclass
class SFTExample:
    """SFT training example (golden trajectory)."""

    task: str
    messages: list[Message]
    final_code: str


@dataclass
class GRPOPrompt:
    """GRPO prompt (task + repo snapshot ref)."""

    task: str
    repo_snapshot: str  # Git commit SHA or archive ref
    target_file: str


@dataclass
class RewardResult:
    """Result of running checks on a proposed patch."""

    typecheck_passed: bool
    lint_passed: bool
    tests_passed: bool
    test_pass_fraction: float  # 0.0 to 1.0
    total_score: float  # Shaped reward combining all checks
    details: dict[str, Any]


@dataclass
class TrainingConfig:
    """Configuration for SFT+GRPO training."""

    model: str  # e.g., "Qwen/Qwen2.5-Coder-7B-Instruct"
    dataset: str  # HF dataset id or local path
    output_dir: str
    sft_steps: int = 100
    grpo_steps: int = 500
    learning_rate: float = 2e-5
    batch_size: int = 4
    lora_r: int = 16
    lora_alpha: int = 32
    lora_dropout: float = 0.05


@dataclass
class HFJobsConfig:
    """Configuration for HF Jobs launch."""

    flavor: str  # e.g., "a10g-small", "rtx-pro-6000", "h200", "2x h200"
    timeout: str  # e.g., "90m"
    name: str
    env: dict[str, str]
    image: str = "pytorch/pytorch:2.6.0-cuda12.4-cudnn9-runtime"


FLAVOR_SPECS: dict[str, dict[str, Any]] = {
    "a10g-small": {"gpu": "A10G", "count": 1, "usd_per_hour": 1.00},
    "rtx-pro-6000": {"gpu": "RTX Pro 6000", "count": 1, "usd_per_hour": 2.75},
    "h200": {"gpu": "H200", "count": 1, "usd_per_hour": 5.00},
    "2x h200": {"gpu": "H200", "count": 2, "usd_per_hour": 10.00},
}
