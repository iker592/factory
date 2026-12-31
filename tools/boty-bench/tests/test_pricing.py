"""Tests verifying exact USD pricing parity with `packages/sdk/src/hf-prices.ts`."""

from __future__ import annotations

import re
from pathlib import Path

from boty_bench.pricing import (
    DEFAULT_MODEL,
    HF_MODEL_PRICES,
    ModelPrice,
    TokenUsage,
    calculate_cost_usd,
    lookup_model_price,
)


def test_pinned_hf_prices_match_sdk_source() -> None:
    repo_root = Path(__file__).resolve().parents[3]
    ts_path = repo_root / "packages" / "sdk" / "src" / "hf-prices.ts"
    assert ts_path.is_file(), f"Expected {ts_path} to exist"
    content = ts_path.read_text(encoding="utf-8")

    # Verify Qwen and DeepSeek numbers match packages/sdk/src/hf-prices.ts verbatim.
    for model_id, price in HF_MODEL_PRICES.items():
        pattern = (
            rf"'{re.escape(model_id)}':\s*\{{"
            rf".*?inputPerMillion:\s*([0-9.]+),"
            rf".*?outputPerMillion:\s*([0-9.]+),"
            rf".*?cachedInputPerMillion:\s*([0-9.]+),"
        )
        m = re.search(pattern, content, flags=re.DOTALL)
        assert m is not None, f"Model {model_id} not found in hf-prices.ts"
        assert float(m.group(1)) == price.input_per_million
        assert float(m.group(2)) == price.output_per_million
        assert float(m.group(3)) == price.cached_input_per_million


def test_cost_calculation_with_and_without_provider_suffix() -> None:
    usage = TokenUsage(input_tokens=1_000_000, cached_tokens=200_000, output_tokens=500_000)

    qwen_base = calculate_cost_usd("Qwen/Qwen4-35B-A3B", usage)
    qwen_suffixed = calculate_cost_usd("Qwen/Qwen4-35B-A3B:primeintellect", usage)
    expected_qwen = 0.8 * 0.06 + 0.2 * 0.003 + 0.5 * 0.36
    assert abs(qwen_base - expected_qwen) < 1e-12
    assert abs(qwen_suffixed - expected_qwen) < 1e-12

    ds = calculate_cost_usd("deepseek-ai/DeepSeek-V4.1-Flash-1017:cohere", usage)
    expected_ds = 0.8 * 0.045 + 0.2 * 0.0025 + 0.5 * 0.27
    assert abs(ds - expected_ds) < 1e-12

    ds_1214 = calculate_cost_usd("deepseek-ai/DeepSeek-V4.1-Flash-1214:together", usage)
    expected_ds_1214 = 0.8 * 0.075 + 0.2 * 0.0015 + 0.5 * 0.30
    assert abs(ds_1214 - expected_ds_1214) < 1e-12


def test_unknown_model_and_custom_override() -> None:
    usage = TokenUsage(input_tokens=100_000, cached_tokens=0, output_tokens=50_000)
    assert lookup_model_price("unknown/model:provider") is None
    assert calculate_cost_usd("unknown/model:provider", usage) == 0.0

    custom = ModelPrice("custom", "fp8", 1.0, 2.0, 0.1)
    assert abs(calculate_cost_usd("unknown/model", usage, custom_override=custom) - 0.2) < 1e-12


def test_default_model_is_the_pinned_deepseek_model() -> None:
    """The bench default must be the pinned DeepSeek model, never a Qwen default."""
    assert DEFAULT_MODEL == "deepseek-ai/DeepSeek-V4.1-Flash-1214:together"
    assert "Qwen" not in DEFAULT_MODEL
    # The default must be priced, so a default run never reports $0.
    assert lookup_model_price(DEFAULT_MODEL) is not None
    usage = TokenUsage(input_tokens=1_000_000, cached_tokens=0, output_tokens=0)
    assert calculate_cost_usd(DEFAULT_MODEL, usage) > 0.0
