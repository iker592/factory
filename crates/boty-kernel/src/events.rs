use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum KernelEvent {
    TokenDelta {
        turn: u32,
        delta: String,
    },
    ToolStart {
        turn: u32,
        call_id: String,
        tool: String,
        command: String,
        timeout_s: u64,
    },
    ToolOutput {
        turn: u32,
        call_id: String,
        stream: String,
        chunk: String,
    },
    ToolEnd {
        turn: u32,
        call_id: String,
        exit_code: Option<i32>,
        timed_out: bool,
        cancelled: bool,
        truncated: bool,
        output_path: Option<String>,
        duration_ms: u64,
    },
    Meter {
        turn: u32,
        context_tokens: u64,
        context_window: Option<u64>,
        input_tokens: u64,
        cached_tokens: u64,
        output_tokens: u64,
        cost_usd: f64,
        /// HF router reported cost for this call, when present.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        hf_cost_usd: Option<f64>,
        /// cached input tokens / total input tokens for the run so far.
        #[serde(default)]
        cache_hit_rate: f64,
        elapsed_s: f64,
        line: String,
    },
    TranscriptEdited {
        turn: u32,
        previous_sha256: String,
        new_sha256: String,
        message_count: usize,
        reverted: bool,
        reason: Option<String>,
    },
    Done {
        stop_reason: String,
        turns: u32,
        total_cost_usd: f64,
        #[serde(default)]
        cache_hit_rate: f64,
        result_path: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        trace_id: Option<String>,
        /// Structured run warnings (e.g. a failed OTLP export), never swallowed.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        warnings: Vec<String>,
    },
    Error {
        message: String,
    },
}

impl KernelEvent {
    pub fn event_name(&self) -> &'static str {
        match self {
            KernelEvent::TokenDelta { .. } => "token_delta",
            KernelEvent::ToolStart { .. } => "tool_start",
            KernelEvent::ToolOutput { .. } => "tool_output",
            KernelEvent::ToolEnd { .. } => "tool_end",
            KernelEvent::Meter { .. } => "meter",
            KernelEvent::TranscriptEdited { .. } => "transcript_edited",
            KernelEvent::Done { .. } => "done",
            KernelEvent::Error { .. } => "error",
        }
    }
}
