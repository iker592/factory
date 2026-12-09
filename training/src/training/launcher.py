"""HF Jobs launcher with flavor presets, cost estimation, and dry-run mode."""

from __future__ import annotations

import base64
import hashlib
import os
import subprocess
import time
from dataclasses import dataclass
from typing import Any

from training.types import FLAVOR_SPECS


@dataclass(frozen=True)
class LaunchOptions:
    """HF Jobs launch options."""

    model: str
    dataset: str
    flavor: str = "a10g-small"
    timeout: str = "90m"
    name: str | None = None
    confirm: bool = False
    push_repo: str | None = None
    sft_steps: int = 100
    grpo_steps: int = 500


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
        msg = f"Unknown flavor: {flavor}. Available: {list(FLAVOR_SPECS.keys())}"
        raise ValueError(msg)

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
    return f"""#!/usr/bin/env python3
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


def build_wrapper_script(training_script: str, _model: str) -> str:
    """Build the wrapper script that sets up the environment and runs training."""
    # Encode training script as base64 to avoid shell quoting issues
    script_b64 = base64.b64encode(training_script.encode()).decode("ascii")

    return f"""set -euo pipefail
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


def launch_hf_job(options: LaunchOptions) -> dict[str, Any]:
    """
    Launch (or dry-run) an HF Jobs training run.

    Args:
        options: Launch configuration options

    Returns:
        Job info dict (or dry-run summary if confirm=False)
    """
    # Parse timeout
    if options.timeout.endswith("m"):
        timeout_minutes = int(options.timeout[:-1])
    elif options.timeout.endswith("h"):
        timeout_minutes = int(options.timeout[:-1]) * 60
    else:
        timeout_minutes = 90

    # Cost estimate
    cost = estimate_cost(options.flavor, timeout_minutes)

    # Build scripts
    training_script = build_training_script(
        model=options.model,
        dataset=options.dataset,
        output_dir="/root/factory-training",
        sft_steps=options.sft_steps,
        grpo_steps=options.grpo_steps,
    )
    wrapper_script = build_wrapper_script(training_script, options.model)

    # Generate job name
    if options.name is None:
        timestamp = int(time.time())
        hash_input = f"{options.model}:{options.dataset}:{timestamp}"
        hash_part = hashlib.md5(hash_input.encode()).hexdigest()[:8]
        name = f"factory-{options.flavor}-{hash_part}"
    else:
        name = options.name

    print("\n" + "=" * 80)
    print("HF Jobs Launch Configuration")
    print("=" * 80)
    print(f"Job name:       {name}")
    print(f"Model:          {options.model}")
    print(f"Dataset:        {options.dataset}")
    print(f"Flavor:         {options.flavor} ({cost['gpu']} x{cost['gpu_count']})")
    print(f"Timeout:        {options.timeout} ({timeout_minutes} minutes)")
    print(f"SFT steps:      {options.sft_steps}")
    print(f"GRPO steps:     {options.grpo_steps}")
    if options.push_repo:
        print(f"Push adapter:   {options.push_repo} (private)")
    print()
    print(f"Estimated cost: ${cost['estimated_cost_usd']:.4f} USD")
    print(f"  (${cost['usd_per_hour']:.2f}/hr x {cost['billable_minutes']} billable minutes)")
    print("=" * 80)

    if not options.confirm:
        print("\n⚠️  DRY RUN MODE (use --confirm to launch)")
        return {
            "status": "dry_run",
            "cost": cost,
            "name": name,
        }

    # Real launch with HF CLI
    env = os.environ.copy()
    if options.push_repo:
        env["PUSH_REPO"] = options.push_repo

    cmd = [
        "hf",
        "jobs",
        "create",
        "--flavor",
        options.flavor,
        "--timeout",
        options.timeout,
        "--name",
        name,
        "--script",
        "-",  # Read from stdin
    ]

    try:
        result = subprocess.run(
            cmd,
            input=wrapper_script,
            text=True,
            capture_output=True,
            env=env,
            check=False,
        )

        if result.returncode == 0:
            print(f"\n✅ Launched: {name}")
            return {
                "status": "launched",
                "name": name,
                "cost": cost,
            }

        print(f"\n❌ Launch failed: {result.stderr}")
        return {
            "status": "failed",
            "error": result.stderr,
            "cost": cost,
        }

    except Exception as e:
        print(f"\n❌ Error: {e}")
        return {
            "status": "error",
            "error": str(e),
            "cost": cost,
        }
