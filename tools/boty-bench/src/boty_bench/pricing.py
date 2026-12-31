"""Pinned Hugging Face Router model pricing matching `packages/sdk/src/hf-prices.ts`."""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class ModelPrice:
    provider: str
    precision: str
    input_per_million: float
    output_per_million: float
    cached_input_per_million: float


@dataclass(frozen=True)
class TokenUsage:
    input_tokens: int = 0
    cached_tokens: int = 0
    output_tokens: int = 0


# Synced with `packages/sdk/src/hf-prices.ts` and `crates/boty-kernel/src/pricing.rs`.
HF_MODEL_PRICES: dict[str, ModelPrice] = {
    "Qwen/Qwen4-35B-A3B": ModelPrice(
        provider="primeintellect",
        precision="fp8",
        input_per_million=0.06,
        output_per_million=0.36,
        cached_input_per_million=0.003,
    ),
    "deepseek-ai/DeepSeek-V4.1-Flash-1017": ModelPrice(
        provider="cohere",
        precision="fp8",
        input_per_million=0.045,
        output_per_million=0.27,
        cached_input_per_million=0.0025,
    ),
    "deepseek-ai/DeepSeek-V4.1-Flash-1214": ModelPrice(
        provider="together",
        precision="fp8",
        input_per_million=0.075,
        output_per_million=0.30,
        cached_input_per_million=0.0015,
    ),
}

DEFAULT_API_BASE = "https://router.huggingface.co/v1"
DEFAULT_API_KEY_ENV = "HF_TOKEN"
DEFAULT_MODEL = "deepseek-ai/DeepSeek-V4.1-Flash-1214:together"
DEFAULT_MAX_TOTAL_USD = 5.0


def lookup_model_price(
    model: str,
    custom_override: ModelPrice | None = None,
) -> ModelPrice | None:
    """Look up pinned pricing for a model ID, stripping any `:provider` suffix internally."""
    if custom_override is not None:
        return custom_override

    if model in HF_MODEL_PRICES:
        return HF_MODEL_PRICES[model]

    if ":" in model:
        base, _provider = model.rsplit(":", 1)
        return HF_MODEL_PRICES.get(base)

    return None


def calculate_cost_usd(
    model: str,
    usage: TokenUsage,
    custom_override: ModelPrice | None = None,
) -> float:
    """Compute exact USD cost for a model call, matching `priceModelCall` in hf-spend.ts."""
    price = lookup_model_price(model, custom_override=custom_override)
    if price is None:
        return 0.0

    cached = min(max(0, usage.cached_tokens), max(0, usage.input_tokens))
    uncached = max(0, usage.input_tokens - cached)
    output = max(0, usage.output_tokens)
    return (
        (uncached / 1_000_000.0) * price.input_per_million
        + (cached / 1_000_000.0) * price.cached_input_per_million
        + (output / 1_000_000.0) * price.output_per_million
    )
