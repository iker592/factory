use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::pricing::ModelPrice;

pub const DEFAULT_BASE_URL: &str = "https://router.huggingface.co/v1";
pub const DEFAULT_MODEL: &str = "deepseek-ai/DeepSeek-V4.1-Flash-1214:together";
pub const DEFAULT_MAX_TURNS: u32 = 100;
pub const DEFAULT_MAX_TOKENS: u32 = 32_000;
pub const DEFAULT_MAX_OUTPUT_BYTES: usize = 16_384;
pub const DEFAULT_BASH_TIMEOUT_S: u64 = 120;

/// Tool surface exposed to the model.
///
/// `freehand` (the default) is bash only, which is the historical behaviour.
/// `standard` adds the cheap `edit` tool alongside bash.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    #[default]
    Freehand,
    Standard,
}

impl Mode {
    pub fn as_str(self) -> &'static str {
        match self {
            Mode::Freehand => "freehand",
            Mode::Standard => "standard",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "freehand" => Some(Mode::Freehand),
            "standard" => Some(Mode::Standard),
            _ => None,
        }
    }
}

/// Configuration errors that must abort a run instead of being ignored.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum ConfigError {
    #[error("invalid BOTY_MODE value {0:?}: expected 'freehand' or 'standard'")]
    InvalidMode(String),
}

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
    /// Tool surface: `freehand` (bash only, default) or `standard` (bash + edit).
    #[serde(default)]
    pub mode: Mode,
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
            mode: Mode::default(),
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
    /// Effective per-call output token ceiling: explicit `max_tokens` or 32_000.
    pub fn resolved_max_tokens(&self) -> u32 {
        self.max_tokens.unwrap_or(DEFAULT_MAX_TOKENS)
    }

    /// Effective tool mode: `BOTY_MODE` overrides the config `mode` when set.
    /// An empty or unrecognised value is an error, never silently ignored.
    pub fn resolved_mode(&self) -> Result<Mode, ConfigError> {
        match std::env::var("BOTY_MODE") {
            Err(std::env::VarError::NotPresent) => Ok(self.mode),
            Err(std::env::VarError::NotUnicode(_)) => {
                Err(ConfigError::InvalidMode("<non-unicode>".to_string()))
            }
            Ok(raw) => Mode::parse(&raw).ok_or(ConfigError::InvalidMode(raw)),
        }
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

#[cfg(test)]
mod tests {
    use super::*;

    /// Serialises the tests that mutate the process-wide `BOTY_MODE` variable.
    static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn with_boty_mode<T>(value: Option<&str>, f: impl FnOnce() -> T) -> T {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let previous = std::env::var("BOTY_MODE").ok();
        match value {
            Some(v) => std::env::set_var("BOTY_MODE", v),
            None => std::env::remove_var("BOTY_MODE"),
        }
        let out = f();
        match previous {
            Some(v) => std::env::set_var("BOTY_MODE", v),
            None => std::env::remove_var("BOTY_MODE"),
        }
        out
    }

    #[test]
    fn unknown_or_empty_boty_mode_is_an_error() {
        let config = RunConfig::default();
        for bad in ["", "   ", "bogus", "standrad"] {
            let err = with_boty_mode(Some(bad), || config.resolved_mode())
                .expect_err("unknown BOTY_MODE must be rejected");
            assert_eq!(err, ConfigError::InvalidMode(bad.to_string()));
        }
        assert_eq!(
            with_boty_mode(Some("standard"), || config.resolved_mode()).unwrap(),
            Mode::Standard
        );
        assert_eq!(
            with_boty_mode(None, || config.resolved_mode()).unwrap(),
            Mode::Freehand
        );
    }
}
