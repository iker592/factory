"""SFT warm start + GRPO training with LoRA via TRL."""

from __future__ import annotations

import json
import os
import time
from pathlib import Path
from typing import Any

from training.types import TrainingConfig


def check_model_compatibility(model_name: str) -> dict[str, Any]:
    """
    Check if model is compatible with TRL GRPO.

    Args:
        model_name: HuggingFace model identifier

    Returns:
        Dict with compatibility info and warnings
    """
    warnings = []
    compatible = True

    # Check for Qwen4-35B hybrid-attention MoE
    if "qwen4-35b" in model_name.lower():
        warnings.append(
            "Qwen4-35B uses hybrid-attention MoE architecture. "
            "TRL support is unverified. Monitor training carefully."
        )

    # Check for known compatible models
    compatible_patterns = ["qwen2.5-coder", "qwen/qwen2.5", "qwen/qwen4"]
    if not any(pattern in model_name.lower() for pattern in compatible_patterns):
        warnings.append(
            f"Model {model_name} not in known-compatible list. May require adjustments."
        )

    return {
        "compatible": compatible,
        "model": model_name,
        "warnings": warnings,
    }


def build_sft_trainer(config: TrainingConfig) -> tuple[Any, Any, Any]:
    """
    Build SFT trainer with LoRA.

    Returns:
        Tuple of (trainer, tokenizer, model)
    """
    try:
        import torch
        from datasets import load_dataset
        from peft import LoraConfig, get_peft_model
        from transformers import (
            AutoModelForCausalLM,
            AutoTokenizer,
            Trainer,
            TrainingArguments,
        )
    except ImportError as e:
        raise ImportError(
            "Training dependencies not installed. Run: pip install -e '.[train]'"
        ) from e

    # Load tokenizer
    tokenizer = AutoTokenizer.from_pretrained(config.model)
    if tokenizer.pad_token is None:
        tokenizer.pad_token = tokenizer.eos_token
    tokenizer.padding_side = "left"

    # Load dataset
    if config.dataset.startswith("iker592/") or "/" in config.dataset:
        # HuggingFace dataset
        dataset = load_dataset(config.dataset, split="train")
    else:
        # Local dataset
        dataset = load_dataset("json", data_files=config.dataset, split="train")

    # Load model
    model = AutoModelForCausalLM.from_pretrained(
        config.model,
        torch_dtype=torch.bfloat16,
        device_map={"": 0},
    )
    model.config.use_cache = False
    if hasattr(model, "enable_input_require_grads"):
        model.enable_input_require_grads()

    # Apply LoRA
    lora_config = LoraConfig(
        r=config.lora_r,
        lora_alpha=config.lora_alpha,
        lora_dropout=config.lora_dropout,
        bias="none",
        task_type="CAUSAL_LM",
        target_modules=[
            "q_proj",
            "k_proj",
            "v_proj",
            "o_proj",
            "gate_proj",
            "up_proj",
            "down_proj",
        ],
    )
    model = get_peft_model(model, lora_config)

    # Training arguments
    training_args = TrainingArguments(
        output_dir=str(Path(config.output_dir) / "sft"),
        num_train_epochs=1,
        per_device_train_batch_size=config.batch_size,
        learning_rate=config.learning_rate,
        lr_scheduler_type="cosine",
        warmup_ratio=0.05,
        bf16=True,
        logging_steps=10,
        save_strategy="steps",
        save_steps=config.sft_steps // 4,
        max_steps=config.sft_steps,
        gradient_checkpointing=True,
        report_to="none",
    )

    trainer = Trainer(
        model=model,
        args=training_args,
        train_dataset=dataset,
        tokenizer=tokenizer,
    )

    return trainer, tokenizer, model


def build_grpo_trainer(
    config: TrainingConfig,
    sft_checkpoint: Path | None = None,
) -> tuple[Any, Any]:
    """
    Build GRPO trainer with LoRA (optionally from SFT checkpoint).

    Returns:
        Tuple of (trainer, tokenizer)
    """
    try:
        import torch
        from datasets import load_dataset
        from peft import LoraConfig
        from transformers import AutoModelForCausalLM, AutoTokenizer
        from trl import GRPOConfig, GRPOTrainer
    except ImportError as e:
        raise ImportError(
            "Training dependencies not installed. Run: pip install -e '.[train]'"
        ) from e

    # Import reward function
    from training.rewards import batch_reward_function

    # Load tokenizer
    tokenizer = AutoTokenizer.from_pretrained(config.model)
    if tokenizer.pad_token is None:
        tokenizer.pad_token = tokenizer.eos_token
    tokenizer.padding_side = "left"

    # Load dataset
    if config.dataset.startswith("iker592/") or "/" in config.dataset:
        dataset = load_dataset(config.dataset, split="train")
    else:
        dataset = load_dataset("json", data_files=config.dataset, split="train")

    # Load model (from SFT checkpoint if provided)
    if sft_checkpoint:
        from peft import PeftModel

        base_model = AutoModelForCausalLM.from_pretrained(
            config.model,
            torch_dtype=torch.bfloat16,
            device_map={"": 0},
        )
        model = PeftModel.from_pretrained(base_model, str(sft_checkpoint))
    else:
        model = AutoModelForCausalLM.from_pretrained(
            config.model,
            torch_dtype=torch.bfloat16,
            device_map={"": 0},
        )

    model.config.use_cache = False
    if hasattr(model, "enable_input_require_grads"):
        model.enable_input_require_grads()

    # LoRA config (if not already applied from SFT)
    lora_config = LoraConfig(
        r=config.lora_r,
        lora_alpha=config.lora_alpha,
        lora_dropout=config.lora_dropout,
        bias="none",
        task_type="CAUSAL_LM",
        target_modules=[
            "q_proj",
            "k_proj",
            "v_proj",
            "o_proj",
            "gate_proj",
            "up_proj",
            "down_proj",
        ],
    )

    # GRPO config
    grpo_config = GRPOConfig(
        output_dir=str(Path(config.output_dir) / "grpo"),
        learning_rate=config.learning_rate,
        lr_scheduler_type="cosine",
        warmup_ratio=0.05,
        per_device_train_batch_size=config.batch_size,
        gradient_accumulation_steps=4,
        num_generations=4,
        generation_batch_size=config.batch_size,
        max_completion_length=512,
        max_prompt_length=1024,
        temperature=0.8,
        max_steps=config.grpo_steps,
        logging_steps=5,
        save_strategy="steps",
        save_steps=config.grpo_steps // 10,
        bf16=True,
        gradient_checkpointing=True,
        report_to="none",
        remove_unused_columns=False,
        use_vllm=False,
        beta=0.0,
        mask_truncated_completions=True,
    )

    # Wrap reward function for GRPO
    def reward_fn(completions: list[Any], **kwargs: Any) -> list[float]:
        # Extract repo info from dataset examples
        # For now, use a placeholder; real implementation needs repo paths
        repo_paths = [Path() for _ in completions]
        target_files = ["dummy.py" for _ in completions]
        return batch_reward_function(completions, repo_paths, target_files)

    trainer = GRPOTrainer(
        model=model,
        reward_funcs=[reward_fn],
        args=grpo_config,
        train_dataset=dataset,
        processing_class=tokenizer,
        peft_config=lora_config if not sft_checkpoint else None,
    )

    return trainer, tokenizer


def run_training(config: TrainingConfig, skip_sft: bool = False) -> dict[str, Any]:
    """
    Run full training pipeline: SFT warm start + GRPO.

    Args:
        config: Training configuration
        skip_sft: Skip SFT warm start (use base model for GRPO)

    Returns:
        Training results dict
    """
    os.makedirs(config.output_dir, exist_ok=True)

    # Check model compatibility
    compat = check_model_compatibility(config.model)
    print(f"Model compatibility check: {compat}")
    if compat["warnings"]:
        for warning in compat["warnings"]:
            print(f"WARNING: {warning}")

    results: dict[str, Any] = {
        "model": config.model,
        "dataset": config.dataset,
        "compatibility": compat,
    }

    sft_checkpoint = None

    # SFT phase
    if not skip_sft:
        print(f"\n=== SFT Phase ({config.sft_steps} steps) ===")
        t0 = time.time()
        try:
            sft_trainer, tokenizer, model = build_sft_trainer(config)
            sft_result = sft_trainer.train()

            # Save SFT checkpoint
            sft_checkpoint_dir = Path(config.output_dir) / "sft_final"
            sft_checkpoint_dir.mkdir(parents=True, exist_ok=True)
            model.save_pretrained(str(sft_checkpoint_dir))
            tokenizer.save_pretrained(str(sft_checkpoint_dir))
            sft_checkpoint = sft_checkpoint_dir

            results["sft"] = {
                "status": "success",
                "steps": sft_trainer.state.global_step,
                "duration_seconds": time.time() - t0,
                "checkpoint": str(sft_checkpoint),
            }
            print(f"SFT complete: {sft_trainer.state.global_step} steps in {time.time() - t0:.1f}s")

        except Exception as e:
            results["sft"] = {
                "status": "failed",
                "error": str(e),
                "duration_seconds": time.time() - t0,
            }
            print(f"SFT failed: {e}")
            return results

    # GRPO phase
    print(f"\n=== GRPO Phase ({config.grpo_steps} steps) ===")
    t0 = time.time()
    try:
        grpo_trainer, tokenizer = build_grpo_trainer(config, sft_checkpoint)
        grpo_result = grpo_trainer.train()

        # Save final adapter
        adapter_dir = Path(config.output_dir) / "adapter_final"
        adapter_dir.mkdir(parents=True, exist_ok=True)
        grpo_trainer.model.save_pretrained(str(adapter_dir))
        tokenizer.save_pretrained(str(adapter_dir))

        results["grpo"] = {
            "status": "success",
            "steps": grpo_trainer.state.global_step,
            "duration_seconds": time.time() - t0,
            "adapter": str(adapter_dir),
        }
        print(f"GRPO complete: {grpo_trainer.state.global_step} steps in {time.time() - t0:.1f}s")

    except Exception as e:
        results["grpo"] = {
            "status": "failed",
            "error": str(e),
            "duration_seconds": time.time() - t0,
        }
        print(f"GRPO failed: {e}")

    # Save results
    results_file = Path(config.output_dir) / "training_results.json"
    with results_file.open("w") as f:
        json.dump(results, f, indent=2)

    return results
