use serde::{Deserialize, Serialize};

/// Pinned Hugging Face router model pricing (USD per 1,000,000 tokens).
/// Kept in sync with `packages/sdk/src/hf-prices.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct ModelPrice {
    pub input_per_million: f64,
    pub output_per_million: f64,
    pub cached_input_per_million: f64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
pub struct TokenUsage {
    pub input_tokens: u64,
    pub cached_tokens: u64,
    pub output_tokens: u64,
    /// Cost reported by the HF router in `usage.cost`, when present.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hf_cost_usd: Option<f64>,
}

pub const QWEN4_35B_PRICE: ModelPrice = ModelPrice {
    input_per_million: 0.06,
    output_per_million: 0.36,
    cached_input_per_million: 0.003,
};

pub const DEEPSEEK_V41_FLASH_PRICE: ModelPrice = ModelPrice {
    input_per_million: 0.045,
    output_per_million: 0.27,
    cached_input_per_million: 0.0025,
};

/// DeepSeek-V4.1-Flash-1214 pinned to the `together` route (builder default).
pub const DEEPSEEK_V41_FLASH_1214_PRICE: ModelPrice = ModelPrice {
    input_per_million: 0.075,
    output_per_million: 0.30,
    cached_input_per_million: 0.0015,
};

/// Look up pinned pricing for a model id.
/// Preserves `:provider` suffixes on the request model string; only strips the
/// suffix internally when matching against the base model pricing table.
pub fn lookup_model_price(model: &str, custom_override: Option<ModelPrice>) -> Option<ModelPrice> {
    if let Some(price) = custom_override {
        return Some(price);
    }

    if let Some(price) = match_base_model(model) {
        return Some(price);
    }

    if let Some((base, _provider)) = model.rsplit_once(':') {
        return match_base_model(base);
    }

    None
}

fn match_base_model(model: &str) -> Option<ModelPrice> {
    match model {
        "Qwen/Qwen4-35B-A3B" => Some(QWEN4_35B_PRICE),
        "deepseek-ai/DeepSeek-V4.1-Flash-1017" => Some(DEEPSEEK_V41_FLASH_PRICE),
        "deepseek-ai/DeepSeek-V4.1-Flash-1214" => Some(DEEPSEEK_V41_FLASH_1214_PRICE),
        _ => None,
    }
}

/// Compute USD cost for a model call, matching `priceModelCall` in `packages/sdk/src/hf-spend.ts`.
pub fn calculate_cost_usd(
    model: &str,
    usage: TokenUsage,
    custom_override: Option<ModelPrice>,
) -> f64 {
    let Some(price) = lookup_model_price(model, custom_override) else {
        return 0.0;
    };
    let cached = usage.cached_tokens.min(usage.input_tokens);
    let uncached = usage.input_tokens.saturating_sub(cached);
    (uncached as f64 / 1_000_000.0) * price.input_per_million
        + (cached as f64 / 1_000_000.0) * price.cached_input_per_million
        + (usage.output_tokens as f64 / 1_000_000.0) * price.output_per_million
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_hf_prices_with_and_without_provider_suffix() {
        let usage = TokenUsage {
            input_tokens: 1_000_000,
            cached_tokens: 200_000,
            output_tokens: 500_000,
            hf_cost_usd: None,
        };
        let qwen_base = calculate_cost_usd("Qwen/Qwen4-35B-A3B", usage, None);
        let qwen_suffixed = calculate_cost_usd("Qwen/Qwen4-35B-A3B:primeintellect", usage, None);
        let expected_qwen = 0.8 * 0.06 + 0.2 * 0.003 + 0.5 * 0.36;
        assert!((qwen_base - expected_qwen).abs() < 1e-12);
        assert!((qwen_suffixed - expected_qwen).abs() < 1e-12);

        let ds = calculate_cost_usd("deepseek-ai/DeepSeek-V4.1-Flash-1017:cohere", usage, None);
        let expected_ds = 0.8 * 0.045 + 0.2 * 0.0025 + 0.5 * 0.27;
        assert!((ds - expected_ds).abs() < 1e-12);

        let ds_1214_base = calculate_cost_usd("deepseek-ai/DeepSeek-V4.1-Flash-1214", usage, None);
        let ds_1214_together =
            calculate_cost_usd("deepseek-ai/DeepSeek-V4.1-Flash-1214:together", usage, None);
        let expected_ds_1214 = 0.8 * 0.075 + 0.2 * 0.0015 + 0.5 * 0.30;
        assert!((ds_1214_base - expected_ds_1214).abs() < 1e-12);
        assert!((ds_1214_together - expected_ds_1214).abs() < 1e-12);
    }
}
