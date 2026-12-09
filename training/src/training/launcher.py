"""HF Jobs launcher with flavor presets, cost estimation, and dry-run mode."""

from __future__ import annotations

import base64
import os
import subprocess
from typing import Any

from training.types import FLAVOR_SPECS


def estimate_cost(flavor: str, timeout_minutes: int) -> dict[str, Any]:
    """
    Estimate cost for an HF Jobs run.

    Args:
        flavor: GPU flavor (e.g., "a10g-small")
        timeout_minutes: Timeout in minutes

    Returns:
        Cost estimation dict
    """
    if flavor not in FLAVOR_SPECS:
        raise ValueError(f"Unknown flavor: {flavor}. Available: {list(FLAVOR_SPECS.keys())}")

    spec = FLAVOR_SPECS[flavor]
    usd_per_hour_obj = spec["usd_per_hour"]
    usd_per_hour = float(usd_per_hour_obj) if isinstance(usd_per_hour_obj, (int, float)) else 0.0

    # HF Jobs bills per started minute
    billable_minutes = timeout_minutes
    cost_usd = (float(billable_minutes) / 60.0) * usd_per_hour

    return {
        "flavor": flavor,
        "gpu": spec["gpu"],
        "gpu_count": spec["count"],
        "usd_per_hour": usd_per_hour,
        "timeout_minutes": timeout_minutes,
        "billable_minutes": billable_minutes,
        "estimated_cost_usd": round(cost_usd, 4),
    }


def build_training_script(
    model: str,
    dataset: str,
    output_dir: str = "/root/factory-training",
    sft_steps: int = 100,
    grpo_steps: int = 500,
) -> str:
    """Build the training script payload for HF Jobs."""
    script = f"""#!/usr/bin/env python3
'''Factory training on HF Jobs: SFT warm start + GRPO.'''
from __future__ import annotations

import json
import os
import sys
import time
from pathlib import Path

# Install factory-training package
print("Installing factory-training...")
os.system("pip install -q git+https://github.com/iker592/factory.git#subdirectory=training")

from training.train import run_training
from training.types import TrainingConfig

def main():
    config = TrainingConfig(
        model="{model}",
        dataset="{dataset}",
        output_dir="{output_dir}",
        sft_steps={sft_steps},
        grpo_steps={grpo_steps},
        learning_rate=2e-5,
        batch_size=4,
        lora_r=16,
        lora_alpha=32,
        lora_dropout=0.05,
    )

    print(f"Starting training: {{config.model}} on {{config.dataset}}")
    print(f"Output: {{config.output_dir}}")
    print(f"SFT steps: {{config.sft_steps}}, GRPO steps: {{config.grpo_steps}}")

    t0 = time.time()
    results = run_training(config)
    duration = time.time() - t0

    print(f"\\n=== Training Complete in {{duration:.1f}}s ===")
    print(json.dumps(results, indent=2))

    # Push adapter to HF Hub if configured
    adapter_dir = Path(config.output_dir) / "adapter_final"
    push_repo = os.environ.get("PUSH_REPO")
    if push_repo and adapter_dir.exists():
        print(f"Pushing adapter to {{push_repo}}...")
        try:
            from huggingface_hub import HfApi
            api = HfApi()
            api.upload_folder(
                folder_path=str(adapter_dir),
                repo_id=push_repo,
                repo_type="model",
                private=True,
            )
            print(f"Pushed to https://huggingface.co/{{push_repo}}")
        except Exception as e:
            print(f"Failed to push: {{e}}")

if __name__ == "__main__":
    main()
"""
    return script  # noqa: RET504


def build_wrapper_script(training_script: str, _model: str) -> str:
    """Build the wrapper script that sets up the environment and runs training."""
    # Encode training script as base64 to avoid shell quoting issues
    script_b64 = base64.b64encode(training_script.encode()).decode("ascii")

    wrapper = f"""set -euo pipefail
export PYTHONUNBUFFERED=1
export HF_HUB_DISABLE_TELEMETRY=1
export TOKENIZERS_PARALLELISM=false

echo "===== Factory Training on HF Jobs ====="
date -u +"%Y-%m-%d %H:%M:%S UTC"
nvidia-smi || true

# Check CUDA
python3 - <<'CUDA_CHECK'
import torch
print(f"PyTorch: {{torch.__version__}}")
print(f"CUDA available: {{torch.cuda.is_available()}}")
if torch.cuda.is_available():
    print(f"Device: {{torch.cuda.get_device_name(0)}}")
    mem_gb = torch.cuda.get_device_properties(0).total_memory / 1e9
    print(f"Memory: {{mem_gb:.2f}} GB")
else:
    raise SystemExit("CUDA not available")
CUDA_CHECK

# Install dependencies
echo "Installing dependencies..."
python3 -m pip install -q --upgrade pip
python3 -m pip install -q \\
    "transformers>=4.51,<5" \\
    "trl>=0.16,<1" \\
    "peft>=0.8" \\
    "datasets>=2.0" \\
    "accelerate>=0.20" \\
    "huggingface-hub>=0.20"

# Decode and run training script
echo "Decoding training script..."
echo "{script_b64}" | base64 -d > /tmp/train.py

echo "Starting training..."
python3 /tmp/train.py

echo "===== Training Complete ====="
date -u +"%Y-%m-%d %H:%M:%S UTC"
"""
    return wrapper  # noqa: RET504


def launch_hf_job(
    *,
    model: str,
    dataset: str,
    flavor: str = "a10g-small",
    timeout: str = "90m",
    name: str | None = None,
    confirm: bool = False,
    push_repo: str | None = None,
    sft_steps: int = 100,
    grpo_steps: int = 500,
) -> dict[str, Any]:
    """
    Launch (or dry-run) an HF Jobs training run.

    Args:
        model: Model identifier (e.g., "Qwen/Qwen2.5-Coder-7B-Instruct")
        dataset: Dataset identifier (e.g., "iker592/factory-sft-v1")
        flavor: GPU flavor
        timeout: Timeout string (e.g., "90m")
        name: Job name (auto-generated if None)
        confirm: If False, dry-run only (default)
        push_repo: HF repo to push adapter (private)
        sft_steps: SFT training steps
        grpo_steps: GRPO training steps

    Returns:
        Launch result dict

    Raises:
        ValueError: If HF_TOKEN not set or invalid flavor
    """
    # Check HF_TOKEN
    if not os.environ.get("HF_TOKEN"):
        raise ValueError("HF_TOKEN environment variable not set")

    # Validate flavor
    if flavor not in FLAVOR_SPECS:
        raise ValueError(f"Unknown flavor: {flavor}. Available: {list(FLAVOR_SPECS.keys())}")

    # Parse timeout
    timeout_minutes = int(timeout.rstrip("mh"))
    if timeout.endswith("h"):
        timeout_minutes *= 60

    # Estimate cost
    cost = estimate_cost(flavor, timeout_minutes)

    # Generate job name
    if name is None:
        import hashlib
        import time

        timestamp = int(time.time())
        hash_part = hashlib.md5(f"{model}{dataset}{timestamp}".encode()).hexdigest()[:8]
        name = f"factory-{flavor}-{hash_part}"

    print("\n" + "=" * 80)
    print("HF Jobs Launch Configuration")
    print("=" * 80)
    print(f"Model:          {model}")
    print(f"Dataset:        {dataset}")
    print(f"Flavor:         {flavor} ({cost['gpu']} x{cost['gpu_count']})")
    print(f"Timeout:        {timeout}")
    print(f"Name:           {name}")
    print(f"SFT steps:      {sft_steps}")
    print(f"GRPO steps:     {grpo_steps}")
    if push_repo:
        print(f"Push adapter:   {push_repo} (private)")
    print()
    print(f"Estimated cost: ${cost['estimated_cost_usd']:.4f} USD")
    print(f"  (${cost['usd_per_hour']:.2f}/hr × {cost['billable_minutes']} billable minutes)")
    print("=" * 80)

    if not confirm:
        print("\n⚠️  DRY RUN MODE (use --confirm to launch)")
        return {
            "status": "dry_run",
            "cost": cost,
            "config": {
                "model": model,
                "dataset": dataset,
                "flavor": flavor,
                "name": name,
            },
        }

    print("\n🚀 Launching HF Jobs run...")

    # Build training script
    training_script = build_training_script(
        model, dataset, sft_steps=sft_steps, grpo_steps=grpo_steps
    )
    wrapper = build_wrapper_script(training_script, model)

    # Build HF Jobs command
    image = "pytorch/pytorch:2.6.0-cuda12.4-cudnn9-runtime"
    cmd = [
        "hf",
        "jobs",
        "run",
        "--name",
        name,
        "--flavor",
        flavor,
        "--timeout",
        timeout,
        "--secrets",
        "HF_TOKEN",
        "--env",
        "PYTHONUNBUFFERED=1",
        "--env",
        "HF_HUB_DISABLE_TELEMETRY=1",
        "--env",
        "TOKENIZERS_PARALLELISM=false",
    ]

    if push_repo:
        cmd += ["--env", f"PUSH_REPO={push_repo}"]

    cmd += ["--detach", "--quiet", image, "bash", "-c", wrapper]

    # Launch
    try:
        result = subprocess.run(cmd, capture_output=True, text=True, check=False)
        if result.returncode == 0:
            job_id = result.stdout.strip()
            print(f"✅ Job launched: {job_id}")
            print(f"   Track: hf jobs status {job_id}")
            return {
                "status": "launched",
                "job_id": job_id,
                "cost": cost,
                "config": {
                    "model": model,
                    "dataset": dataset,
                    "flavor": flavor,
                    "name": name,
                },
            }
        print(f"❌ Launch failed: {result.stderr}")
        return {
            "status": "failed",
            "error": result.stderr,
            "cost": cost,
        }

    except Exception as e:
        print(f"❌ Launch error: {e}")
        return {
            "status": "error",
            "error": str(e),
            "cost": cost,
        }
