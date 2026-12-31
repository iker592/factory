use serde::{Deserialize, Serialize};

use crate::pricing::ModelPrice;

pub const DEFAULT_BASE_URL: &str = "https://router.huggingface.co/v1";
pub const DEFAULT_MODEL: &str = "deepseek-ai/DeepSeek-V4.1-Flash-1214:together";
pub const DEFAULT_MAX_TURNS: u32 = 100;
pub const DEFAULT_MAX_TOKENS: u32 = 16_000;
pub const DEFAULT_MAX_OUTPUT_BYTES: usize = 16_384;
pub const DEFAULT_BASH_TIMEOUT_S: u64 = 120;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ApiMode {
    #[default]
    ChatCompletions,
    Responses,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RunConfig {
    #[serde(default = "default_base_url")]
    pub base_url: String,
    #[serde(default = "default_model")]
    pub model: String,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub api_mode: ApiMode,
    #[serde(default)]
    pub context_window: Option<u64>,
    #[serde(default = "default_max_turns")]
    pub max_turns: u32,
    #[serde(default)]
    pub max_cost_usd: Option<f64>,
    #[serde(default = "default_max_output_bytes")]
    pub max_output_bytes: usize,
    #[serde(default = "default_bash_timeout_s")]
    pub default_timeout_s: u64,
    #[serde(default)]
    pub temperature: Option<f32>,
    #[serde(default)]
    pub max_tokens: Option<u32>,
    #[serde(default)]
    pub pricing: Option<ModelPrice>,
}

fn default_base_url() -> String {
    DEFAULT_BASE_URL.to_string()
}

fn default_model() -> String {
    DEFAULT_MODEL.to_string()
}

fn default_max_turns() -> u32 {
    DEFAULT_MAX_TURNS
}

fn default_max_output_bytes() -> usize {
    DEFAULT_MAX_OUTPUT_BYTES
}

fn default_bash_timeout_s() -> u64 {
    DEFAULT_BASH_TIMEOUT_S
}

impl Default for RunConfig {
    fn default() -> Self {
        Self {
            base_url: default_base_url(),
            model: default_model(),
            api_key: None,
            api_mode: ApiMode::default(),
            context_window: None,
            max_turns: default_max_turns(),
            max_cost_usd: None,
            max_output_bytes: default_max_output_bytes(),
            default_timeout_s: default_bash_timeout_s(),
            temperature: None,
            max_tokens: None,
            pricing: None,
        }
    }
}

impl RunConfig {
    /// Effective per-call output token ceiling: explicit `max_tokens` or 16_000.
    pub fn resolved_max_tokens(&self) -> u32 {
        self.max_tokens.unwrap_or(DEFAULT_MAX_TOKENS)
    }

    pub fn resolved_api_key(&self) -> Option<String> {
        if let Some(key) = &self.api_key {
            if !key.trim().is_empty() {
                return Some(key.clone());
            }
        }
        std::env::var("HF_TOKEN")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .or_else(|| {
                std::env::var("OPENAI_API_KEY")
                    .ok()
                    .filter(|v| !v.trim().is_empty())
            })
    }
}
