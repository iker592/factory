use std::collections::BTreeMap;

use futures_util::StreamExt;
use reqwest::Client;
use serde_json::{json, Value};
use thiserror::Error;
use tokio_util::sync::CancellationToken;

use crate::config::{ApiMode, Mode, RunConfig};
use crate::pricing::TokenUsage;
use crate::transcript::{Message, ToolCall, ToolCallFunction};

#[derive(Debug, Error)]
pub enum LlmError {
    #[error("provider rejected request (HTTP {status}): {body}")]
    ProviderRejected { status: u16, body: String },
    #[error("HTTP error (status {status}): {body}")]
    HttpStatus { status: u16, body: String },
    #[error("network/request error: {0}")]
    Request(#[from] reqwest::Error),
    #[error("response parse error: {0}")]
    Parse(String),
    #[error("request cancelled")]
    Cancelled,
    #[error("config error: {0}")]
    Config(#[from] crate::config::ConfigError),
}

#[derive(Debug, Clone)]
pub struct LlmResponse {
    pub content: Option<String>,
    pub tool_calls: Vec<ToolCall>,
    pub usage: TokenUsage,
    pub finish_reason: Option<String>,
}

pub struct LlmClient {
    http: Client,
}

impl Default for LlmClient {
    fn default() -> Self {
        Self::new()
    }
}

impl LlmClient {
    pub fn new() -> Self {
        let http = Client::builder()
            .tcp_nodelay(true)
            .pool_idle_timeout(std::time::Duration::from_secs(90))
            .pool_max_idle_per_host(4)
            .build()
            .unwrap_or_else(|_| Client::new());
        Self { http }
    }

    pub async fn stream_completion<F>(
        &self,
        config: &RunConfig,
        messages: &[Message],
        cancel: CancellationToken,
        on_delta: F,
    ) -> Result<LlmResponse, LlmError>
    where
        F: FnMut(&str),
    {
        match config.api_mode {
            ApiMode::ChatCompletions => {
                self.stream_chat_completions(config, messages, cancel, on_delta)
                    .await
            }
            ApiMode::Responses => {
                self.stream_responses(config, messages, cancel, on_delta)
                    .await
            }
        }
    }

    async fn stream_chat_completions<F>(
        &self,
        config: &RunConfig,
        messages: &[Message],
        cancel: CancellationToken,
        mut on_delta: F,
    ) -> Result<LlmResponse, LlmError>
    where
        F: FnMut(&str),
    {
        let base = config.base_url.trim_end_matches('/');
        let url = format!("{base}/chat/completions");
        let mode = config.resolved_mode()?;

        let mut payload = json!({
            "model": config.model,
            "messages": messages,
            "tools": tool_schemas_chat(mode),
            "stream": true,
            "stream_options": { "include_usage": true }
        });
        if let Some(temp) = config.temperature {
            payload["temperature"] = json!(temp);
        }
        payload["max_tokens"] = json!(config.resolved_max_tokens());

        let mut req = self.http.post(&url).json(&payload);
        if let Some(key) = config.resolved_api_key() {
            req = req.bearer_auth(key);
        }

        let response = tokio::select! {
            res = req.send() => res?,
            _ = cancel.cancelled() => return Err(LlmError::Cancelled),
        };

        let status = response.status();
        if !status.is_success() {
            let code = status.as_u16();
            let body = response.text().await.unwrap_or_default();
            if code == 400 || code == 422 {
                return Err(LlmError::ProviderRejected { status: code, body });
            }
            return Err(LlmError::HttpStatus { status: code, body });
        }

        let is_sse = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .map(|ct| ct.contains("text/event-stream"))
            .unwrap_or(false);

        if !is_sse {
            let body = response.text().await?;
            let val: Value = serde_json::from_str(&body)
                .map_err(|e| LlmError::Parse(format!("invalid JSON body: {e}")))?;
            return parse_non_streaming_chat(&val, &mut on_delta);
        }

        let mut content = String::new();
        let mut tool_acc: BTreeMap<usize, PartialToolCall> = BTreeMap::new();
        let mut usage = TokenUsage::default();
        let mut finish_reason: Option<String> = None;
        let mut line_buf = String::new();
        let mut stream = response.bytes_stream();

        loop {
            let next_chunk = tokio::select! {
                chunk = stream.next() => chunk,
                _ = cancel.cancelled() => return Err(LlmError::Cancelled),
            };
            let Some(chunk_res) = next_chunk else {
                break;
            };
            let bytes = chunk_res?;
            line_buf.push_str(&String::from_utf8_lossy(&bytes));

            while let Some(pos) = line_buf.find('\n') {
                let raw_line = line_buf[..pos].trim_end_matches('\r').to_string();
                line_buf.drain(..=pos);

                if let Some(data) = raw_line.strip_prefix("data:") {
                    let data = data.trim();
                    if data.is_empty() || data == "[DONE]" {
                        continue;
                    }
                    let val: Value = serde_json::from_str(data)
                        .map_err(|e| LlmError::Parse(format!("invalid SSE JSON: {e}")))?;
                    process_chat_chunk(
                        &val,
                        &mut content,
                        &mut tool_acc,
                        &mut usage,
                        &mut finish_reason,
                        &mut on_delta,
                    );
                }
            }
        }

        if let Some(data) = line_buf.trim().strip_prefix("data:") {
            let data = data.trim();
            if !data.is_empty() && data != "[DONE]" {
                if let Ok(val) = serde_json::from_str::<Value>(data) {
                    process_chat_chunk(
                        &val,
                        &mut content,
                        &mut tool_acc,
                        &mut usage,
                        &mut finish_reason,
                        &mut on_delta,
                    );
                }
            }
        }

        let tool_calls = tool_acc
            .into_values()
            .enumerate()
            .map(|(idx, tc)| tc.finalize(idx))
            .collect();

        Ok(LlmResponse {
            content: if content.is_empty() {
                None
            } else {
                Some(content)
            },
            tool_calls,
            usage,
            finish_reason,
        })
    }

    async fn stream_responses<F>(
        &self,
        config: &RunConfig,
        messages: &[Message],
        cancel: CancellationToken,
        mut on_delta: F,
    ) -> Result<LlmResponse, LlmError>
    where
        F: FnMut(&str),
    {
        let base = config.base_url.trim_end_matches('/');
        let url = format!("{base}/responses");
        let mode = config.resolved_mode()?;

        let input_items = messages_to_responses_input(messages);
        let mut payload = json!({
            "model": config.model,
            "input": input_items,
            "tools": tool_schemas_responses(mode),
            "stream": true
        });
        if let Some(temp) = config.temperature {
            payload["temperature"] = json!(temp);
        }
        payload["max_output_tokens"] = json!(config.resolved_max_tokens());

        let mut req = self.http.post(&url).json(&payload);
        if let Some(key) = config.resolved_api_key() {
            req = req.bearer_auth(key);
        }

        let response = tokio::select! {
            res = req.send() => res?,
            _ = cancel.cancelled() => return Err(LlmError::Cancelled),
        };

        let status = response.status();
        if !status.is_success() {
            let code = status.as_u16();
            let body = response.text().await.unwrap_or_default();
            if code == 400 || code == 422 {
                return Err(LlmError::ProviderRejected { status: code, body });
            }
            return Err(LlmError::HttpStatus { status: code, body });
        }

        let is_sse = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .map(|ct| ct.contains("text/event-stream"))
            .unwrap_or(false);

        if !is_sse {
            let body = response.text().await?;
            let val: Value = serde_json::from_str(&body)
                .map_err(|e| LlmError::Parse(format!("invalid Responses JSON body: {e}")))?;
            return parse_non_streaming_responses(&val, &mut on_delta);
        }

        let mut content = String::new();
        let mut tool_acc: BTreeMap<String, PartialToolCall> = BTreeMap::new();
        let mut usage = TokenUsage::default();
        let mut finish_reason: Option<String> = None;
        let mut line_buf = String::new();
        let mut stream = response.bytes_stream();

        loop {
            let next_chunk = tokio::select! {
                chunk = stream.next() => chunk,
                _ = cancel.cancelled() => return Err(LlmError::Cancelled),
            };
            let Some(chunk_res) = next_chunk else {
                break;
            };
            let bytes = chunk_res?;
            line_buf.push_str(&String::from_utf8_lossy(&bytes));

            while let Some(pos) = line_buf.find('\n') {
                let raw_line = line_buf[..pos].trim_end_matches('\r').to_string();
                line_buf.drain(..=pos);

                if let Some(data) = raw_line.strip_prefix("data:") {
                    let data = data.trim();
                    if data.is_empty() || data == "[DONE]" {
                        continue;
                    }
                    let val: Value = serde_json::from_str(data)
                        .map_err(|e| LlmError::Parse(format!("invalid Responses SSE JSON: {e}")))?;
                    process_responses_event(
                        &val,
                        &mut content,
                        &mut tool_acc,
                        &mut usage,
                        &mut finish_reason,
                        &mut on_delta,
                    );
                }
            }
        }

        let tool_calls = tool_acc
            .into_values()
            .enumerate()
            .map(|(idx, tc)| tc.finalize(idx))
            .collect();

        Ok(LlmResponse {
            content: if content.is_empty() {
                None
            } else {
                Some(content)
            },
            tool_calls,
            usage,
            finish_reason,
        })
    }
}

#[derive(Default)]
struct PartialToolCall {
    id: String,
    name: String,
    arguments: String,
}

impl PartialToolCall {
    fn finalize(self, idx: usize) -> ToolCall {
        ToolCall {
            id: if self.id.is_empty() {
                format!("call_{idx}")
            } else {
                self.id
            },
            kind: "function".to_string(),
            function: ToolCallFunction {
                name: self.name,
                arguments: self.arguments,
            },
        }
    }
}

fn process_chat_chunk<F: FnMut(&str)>(
    val: &Value,
    content: &mut String,
    tool_acc: &mut BTreeMap<usize, PartialToolCall>,
    usage: &mut TokenUsage,
    finish_reason: &mut Option<String>,
    on_delta: &mut F,
) {
    if let Some(u) = val.get("usage").and_then(|v| v.as_object()) {
        *usage = parse_usage_object(u);
    }

    if let Some(choices) = val.get("choices").and_then(|v| v.as_array()) {
        if let Some(first) = choices.first() {
            if let Some(reason) = first.get("finish_reason").and_then(|v| v.as_str()) {
                if !reason.is_empty() {
                    *finish_reason = Some(reason.to_string());
                }
            }
            if let Some(delta) = first.get("delta") {
                if let Some(text) = delta.get("content").and_then(|v| v.as_str()) {
                    if !text.is_empty() {
                        content.push_str(text);
                        on_delta(text);
                    }
                }
                if let Some(tcs) = delta.get("tool_calls").and_then(|v| v.as_array()) {
                    for tc in tcs {
                        let idx = tc.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                        let entry = tool_acc.entry(idx).or_default();
                        if let Some(id) = tc.get("id").and_then(|v| v.as_str()) {
                            entry.id.push_str(id);
                        }
                        if let Some(func) = tc.get("function") {
                            if let Some(name) = func.get("name").and_then(|v| v.as_str()) {
                                entry.name.push_str(name);
                            }
                            if let Some(args) = func.get("arguments").and_then(|v| v.as_str()) {
                                entry.arguments.push_str(args);
                            }
                        }
                    }
                }
            }
        }
    }
}

fn parse_non_streaming_chat<F: FnMut(&str)>(
    val: &Value,
    on_delta: &mut F,
) -> Result<LlmResponse, LlmError> {
    let usage = val
        .get("usage")
        .and_then(|v| v.as_object())
        .map(parse_usage_object)
        .unwrap_or_default();

    let first_choice = val
        .get("choices")
        .and_then(|v| v.as_array())
        .and_then(|arr| arr.first());
    let finish_reason = first_choice
        .and_then(|c| c.get("finish_reason"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let message = first_choice
        .and_then(|c| c.get("message"))
        .ok_or_else(|| LlmError::Parse("missing choices[0].message".to_string()))?;

    let content = message
        .get("content")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    if let Some(text) = &content {
        if !text.is_empty() {
            on_delta(text);
        }
    }

    let mut tool_calls = Vec::new();
    if let Some(tcs) = message.get("tool_calls").and_then(|v| v.as_array()) {
        for (idx, tc) in tcs.iter().enumerate() {
            let id = tc
                .get("id")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
                .unwrap_or_else(|| format!("call_{idx}"));
            let func = tc.get("function").unwrap_or(&Value::Null);
            let name = func
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let arguments = func
                .get("arguments")
                .and_then(|v| v.as_str())
                .unwrap_or("{}")
                .to_string();
            tool_calls.push(ToolCall {
                id,
                kind: "function".to_string(),
                function: ToolCallFunction { name, arguments },
            });
        }
    }

    Ok(LlmResponse {
        content,
        tool_calls,
        usage,
        finish_reason,
    })
}

fn process_responses_event<F: FnMut(&str)>(
    val: &Value,
    content: &mut String,
    tool_acc: &mut BTreeMap<String, PartialToolCall>,
    usage: &mut TokenUsage,
    finish_reason: &mut Option<String>,
    on_delta: &mut F,
) {
    let event_type = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
    match event_type {
        "response.output_text.delta" => {
            if let Some(delta) = val.get("delta").and_then(|v| v.as_str()) {
                if !delta.is_empty() {
                    content.push_str(delta);
                    on_delta(delta);
                }
            }
        }
        "response.output_item.added" => {
            if let Some(item) = val.get("item") {
                if item.get("type").and_then(|v| v.as_str()) == Some("function_call") {
                    let key = item
                        .get("id")
                        .or_else(|| item.get("call_id"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("fc_0")
                        .to_string();
                    let entry = tool_acc.entry(key).or_default();
                    if let Some(call_id) = item.get("call_id").and_then(|v| v.as_str()) {
                        entry.id = call_id.to_string();
                    }
                    if let Some(name) = item.get("name").and_then(|v| v.as_str()) {
                        entry.name = name.to_string();
                    }
                    if let Some(args) = item.get("arguments").and_then(|v| v.as_str()) {
                        if !args.is_empty() {
                            entry.arguments = args.to_string();
                        }
                    }
                }
            }
        }
        "response.function_call_arguments.delta" => {
            let key = val
                .get("item_id")
                .or_else(|| val.get("call_id"))
                .and_then(|v| v.as_str())
                .unwrap_or("fc_0")
                .to_string();
            let entry = tool_acc.entry(key).or_default();
            if let Some(delta) = val.get("delta").and_then(|v| v.as_str()) {
                entry.arguments.push_str(delta);
            }
        }
        "response.output_item.done" => {
            if let Some(item) = val.get("item") {
                if item.get("type").and_then(|v| v.as_str()) == Some("function_call") {
                    let key = item
                        .get("id")
                        .or_else(|| item.get("call_id"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("fc_0")
                        .to_string();
                    let entry = tool_acc.entry(key).or_default();
                    if let Some(call_id) = item.get("call_id").and_then(|v| v.as_str()) {
                        entry.id = call_id.to_string();
                    }
                    if let Some(name) = item.get("name").and_then(|v| v.as_str()) {
                        entry.name = name.to_string();
                    }
                    if let Some(args) = item.get("arguments").and_then(|v| v.as_str()) {
                        entry.arguments = args.to_string();
                    }
                }
            }
        }
        "response.completed" => {
            if let Some(status) = val
                .get("response")
                .and_then(|r| r.get("status"))
                .and_then(|v| v.as_str())
            {
                *finish_reason = Some(status.to_string());
            } else {
                *finish_reason = Some("completed".to_string());
            }
            if let Some(u) = val
                .get("response")
                .and_then(|r| r.get("usage"))
                .or_else(|| val.get("usage"))
                .and_then(|v| v.as_object())
            {
                *usage = parse_usage_object(u);
            }
        }
        _ => {}
    }
}

fn parse_non_streaming_responses<F: FnMut(&str)>(
    val: &Value,
    on_delta: &mut F,
) -> Result<LlmResponse, LlmError> {
    let usage = val
        .get("usage")
        .and_then(|v| v.as_object())
        .map(parse_usage_object)
        .unwrap_or_default();

    let finish_reason = val
        .get("status")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .or_else(|| Some("completed".to_string()));

    let mut content = String::new();
    let mut tool_calls = Vec::new();

    if let Some(output) = val.get("output").and_then(|v| v.as_array()) {
        for (idx, item) in output.iter().enumerate() {
            match item.get("type").and_then(|v| v.as_str()).unwrap_or("") {
                "message" => {
                    if let Some(parts) = item.get("content").and_then(|v| v.as_array()) {
                        for part in parts {
                            if let Some(text) = part.get("text").and_then(|v| v.as_str()) {
                                content.push_str(text);
                                on_delta(text);
                            }
                        }
                    }
                }
                "function_call" => {
                    let id = item
                        .get("call_id")
                        .or_else(|| item.get("id"))
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                        .unwrap_or_else(|| format!("call_{idx}"));
                    let name = item
                        .get("name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let arguments = item
                        .get("arguments")
                        .and_then(|v| v.as_str())
                        .unwrap_or("{}")
                        .to_string();
                    tool_calls.push(ToolCall {
                        id,
                        kind: "function".to_string(),
                        function: ToolCallFunction { name, arguments },
                    });
                }
                _ => {}
            }
        }
    }

    Ok(LlmResponse {
        content: if content.is_empty() {
            None
        } else {
            Some(content)
        },
        tool_calls,
        usage,
        finish_reason,
    })
}

fn parse_usage_object(u: &serde_json::Map<String, Value>) -> TokenUsage {
    let input_tokens = u
        .get("prompt_tokens")
        .or_else(|| u.get("input_tokens"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let output_tokens = u
        .get("completion_tokens")
        .or_else(|| u.get("output_tokens"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let cached_tokens = u
        .get("prompt_tokens_details")
        .and_then(|d| d.get("cached_tokens"))
        .or_else(|| {
            u.get("input_tokens_details")
                .and_then(|d| d.get("cached_tokens"))
        })
        .or_else(|| u.get("cached_tokens"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0);

    let hf_cost_usd = u
        .get("cost")
        .or_else(|| u.get("total_cost"))
        .or_else(|| u.get("cost_usd"))
        .and_then(|v| v.as_f64())
        .filter(|c| c.is_finite() && *c >= 0.0);

    TokenUsage {
        input_tokens,
        cached_tokens,
        output_tokens,
        hf_cost_usd,
    }
}

fn messages_to_responses_input(messages: &[Message]) -> Vec<Value> {
    let mut items = Vec::new();
    for msg in messages {
        match msg.role.as_str() {
            "system" | "user" => {
                items.push(json!({
                    "role": msg.role,
                    "content": msg.content.clone().unwrap_or_default()
                }));
            }
            "assistant" => {
                if let Some(text) = &msg.content {
                    if !text.is_empty() {
                        items.push(json!({
                            "role": "assistant",
                            "content": text
                        }));
                    }
                }
                if let Some(tcs) = &msg.tool_calls {
                    for tc in tcs {
                        items.push(json!({
                            "type": "function_call",
                            "call_id": tc.id,
                            "name": tc.function.name,
                            "arguments": tc.function.arguments
                        }));
                    }
                }
            }
            "tool" => {
                items.push(json!({
                    "type": "function_call_output",
                    "call_id": msg.tool_call_id.clone().unwrap_or_default(),
                    "output": msg.content.clone().unwrap_or_default()
                }));
            }
            _ => {}
        }
    }
    items
}

/// Tool list for the chat-completions API, chosen by the run mode.
pub fn tool_schemas_chat(mode: Mode) -> Vec<Value> {
    let mut tools = vec![bash_tool_chat_schema()];
    if mode == Mode::Standard {
        tools.push(edit_tool_chat_schema());
    }
    tools
}

/// Tool list for the responses API, chosen by the run mode.
pub fn tool_schemas_responses(mode: Mode) -> Vec<Value> {
    let mut tools = vec![bash_tool_responses_schema()];
    if mode == Mode::Standard {
        tools.push(edit_tool_responses_schema());
    }
    tools
}

/// Names of the tools exposed in `mode`.
pub fn tool_names(mode: Mode) -> Vec<&'static str> {
    match mode {
        Mode::Freehand => vec!["bash"],
        Mode::Standard => vec!["bash", "edit"],
    }
}

fn edit_tool_parameters() -> Value {
    json!({
        "type": "object",
        "properties": {
            "path": {
                "type": "string",
                "description": "File path relative to the workspace root."
            },
            "old_string": {
                "type": "string",
                "description": "Exact text to replace; must occur exactly once in the file."
            },
            "new_string": {
                "type": "string",
                "description": "Replacement text (may be empty to delete)."
            },
            "create": {
                "type": "boolean",
                "description": "Create the file instead of editing it (fails if it exists)."
            },
            "content": {
                "type": "string",
                "description": "Initial content when create is true."
            },
            "diff": {
                "type": "string",
                "description": "Optional unified diff to apply instead of old_string/new_string."
            }
        },
        "required": ["path"]
    })
}

fn edit_tool_chat_schema() -> Value {
    json!({
        "type": "function",
        "function": {
            "name": "edit",
            "description": "Cheap targeted edit: replace one exact old_string with new_string, create a file, or apply a unified diff. Prefer this over bash heredocs for edits.",
            "parameters": edit_tool_parameters()
        }
    })
}

fn edit_tool_responses_schema() -> Value {
    json!({
        "type": "function",
        "name": "edit",
        "description": "Cheap targeted edit: replace one exact old_string with new_string, create a file, or apply a unified diff. Prefer this over bash heredocs for edits.",
        "parameters": edit_tool_parameters()
    })
}

fn bash_tool_chat_schema() -> Value {
    json!({
        "type": "function",
        "function": {
            "name": "bash",
            "description": "Execute a bash command in the workspace.",
            "parameters": {
                "type": "object",
                "properties": {
                    "command": {
                        "type": "string",
                        "description": "Shell command to execute via bash -c."
                    },
                    "timeout_s": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 86400,
                        "description": "Optional timeout in seconds (default 120, range 1..=86400)."
                    }
                },
                "required": ["command"]
            }
        }
    })
}

fn bash_tool_responses_schema() -> Value {
    json!({
        "type": "function",
        "name": "bash",
        "description": "Execute a bash command in the workspace.",
        "parameters": {
            "type": "object",
            "properties": {
                "command": {
                    "type": "string",
                    "description": "Shell command to execute via bash -c."
                },
                "timeout_s": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 86400,
                    "description": "Optional timeout in seconds (default 120, range 1..=86400)."
                }
            },
            "required": ["command"]
        }
    })
}
