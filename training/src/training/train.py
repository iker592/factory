"""Training pipeline: SFT warm start + GRPO fine-tuning."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

# GPU-heavy imports at top level (train.py is a job entrypoint, not imported by CPU tests)
import torch
from datasets import load_dataset
from peft import LoraConfig, PeftModel, get_peft_model
from transformers import (
    AutoModelForCausalLM,
    AutoTokenizer,
    Trainer,
    TrainingArguments,
)
from trl import GRPOConfig, GRPOTrainer

from training.rewards import batch_reward_function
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
        # Local JSON file
        dataset = load_dataset("json", data_files=config.dataset, split="train")

    # Load model
    model = AutoModelForCausalLM.from_pretrained(
        config.model,
        torch_dtype=torch.bfloat16,
        device_map={"": 0},
    )

    # Add LoRA
    lora_config = LoraConfig(
        r=config.lora_r,
        lora_alpha=config.lora_alpha,
        lora_dropout=config.lora_dropout,
        target_modules=["q_proj", "v_proj", "k_proj", "o_proj"],
        bias="none",
        task_type="CAUSAL_LM",
    )
    model = get_peft_model(model, lora_config)
    model.print_trainable_parameters()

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
        gradient_accumulation_steps=1,
        gradient_checkpointing=True,
        remove_unused_columns=False,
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
        # Add fresh LoRA if no SFT checkpoint
        lora_config = LoraConfig(
            r=config.lora_r,
            lora_alpha=config.lora_alpha,
            lora_dropout=config.lora_dropout,
            target_modules=["q_proj", "v_proj", "k_proj", "o_proj"],
            bias="none",
            task_type="CAUSAL_LM",
        )
        model = get_peft_model(model, lora_config)

    # GRPO config
    grpo_config = GRPOConfig(
        output_dir=str(Path(config.output_dir) / "grpo"),
        per_device_train_batch_size=config.batch_size,
        gradient_accumulation_steps=1,
        learning_rate=config.learning_rate,
        max_steps=config.grpo_steps,
        bf16=True,
        logging_steps=10,
        save_strategy="steps",
        save_steps=config.grpo_steps // 4,
        gradient_checkpointing=True,
    )

    # Wrap reward function for GRPO
    def reward_fn(completions: list[str], **_kwargs: dict[str, Any]) -> list[float]:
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
    )

    return trainer, tokenizer


def run_training(config: TrainingConfig) -> dict[str, Any]:
    """
    Run full training pipeline: SFT warm start + GRPO fine-tuning.

    Args:
        config: Training configuration

    Returns:
        Training results dict
    """
    Path(config.output_dir).mkdir(parents=True, exist_ok=True)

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

    # Phase 1: SFT warm start
    if config.sft_steps > 0:
        print(f"\n=== SFT Phase ({config.sft_steps} steps) ===")
        try:
            sft_trainer, tokenizer, model = build_sft_trainer(config)
            sft_result = sft_trainer.train()
            print(f"SFT training complete. Loss: {sft_result.training_loss:.4f}")

            # Save SFT checkpoint
            sft_checkpoint = Path(config.output_dir) / "sft_checkpoint"
            sft_checkpoint.mkdir(exist_ok=True)
            model.save_pretrained(sft_checkpoint)
            tokenizer.save_pretrained(sft_checkpoint)

            results["sft"] = {
                "status": "success",
                "loss": sft_result.training_loss,
                "checkpoint": str(sft_checkpoint),
            }
        except Exception as e:
            print(f"SFT failed: {e}")
            results["sft"] = {"status": "failed", "error": str(e)}
            return results
    else:
        sft_checkpoint = None
        results["sft"] = {"status": "skipped"}

    # Phase 2: GRPO fine-tuning
    if config.grpo_steps > 0:
        print(f"\n=== GRPO Phase ({config.grpo_steps} steps) ===")
        try:
            grpo_trainer, tokenizer = build_grpo_trainer(config, sft_checkpoint)
            grpo_result = grpo_trainer.train()
            print(f"GRPO training complete. Loss: {grpo_result.training_loss:.4f}")

            # Save final adapter
            final_adapter = Path(config.output_dir) / "adapter_final"
            final_adapter.mkdir(exist_ok=True)
            grpo_trainer.model.save_pretrained(final_adapter)
            tokenizer.save_pretrained(final_adapter)

            results["grpo"] = {
                "status": "success",
                "loss": grpo_result.training_loss,
                "adapter": str(final_adapter),
            }
        except Exception as e:
            print(f"GRPO failed: {e}")
            results["grpo"] = {"status": "failed", "error": str(e)}
            return results
    else:
        results["grpo"] = {"status": "skipped"}

    results["status"] = "complete"
    return results


def main(config_path: str) -> dict[str, Any]:
    """
    Entry point for training job.

    Args:
        config_path: Path to training config JSON

    Returns:
        Training results dict
    """
    with Path(config_path).open() as f:
        config_dict = json.load(f)
    config = TrainingConfig(**config_dict)

    return run_training(config)
