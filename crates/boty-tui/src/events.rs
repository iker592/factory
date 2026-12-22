use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CreateSessionResponse {
    pub session_id: String,
    pub ticket: String,
    pub stream_url: String,
    pub expires_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SubmitMessageRequest {
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ActionResponse {
    pub status: String,
    pub session_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum StreamEvent {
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
        result_path: Option<String>,
    },
    Error {
        message: String,
    },
}

#[derive(Debug, Default)]
pub struct SseParser {
    line_buf: Vec<u8>,
    data_lines: Vec<String>,
}

impl SseParser {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push_bytes(&mut self, bytes: &[u8]) -> Vec<String> {
        let mut out = Vec::new();
        for &b in bytes {
            if b == b'\n' {
                if self.line_buf.last() == Some(&b'\r') {
                    self.line_buf.pop();
                }
                let line = String::from_utf8_lossy(&self.line_buf).into_owned();
                self.line_buf.clear();
                self.process_line(&line, &mut out);
            } else {
                self.line_buf.push(b);
            }
        }
        out
    }

    pub fn finish(&mut self) -> Vec<String> {
        let mut out = Vec::new();
        if !self.line_buf.is_empty() {
            if self.line_buf.last() == Some(&b'\r') {
                self.line_buf.pop();
            }
            let line = String::from_utf8_lossy(&self.line_buf).into_owned();
            self.line_buf.clear();
            self.process_line(&line, &mut out);
        }
        self.flush_event(&mut out);
        out
    }

    fn process_line(&mut self, line: &str, out: &mut Vec<String>) {
        if line.is_empty() {
            self.flush_event(out);
            return;
        }
        if line.starts_with(':') {
            return;
        }
        if let Some(rest) = line.strip_prefix("data:") {
            let value = rest.strip_prefix(' ').unwrap_or(rest);
            self.data_lines.push(value.to_string());
        }
    }

    fn flush_event(&mut self, out: &mut Vec<String>) {
        if !self.data_lines.is_empty() {
            out.push(self.data_lines.join("\n"));
            self.data_lines.clear();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sse_parser_handles_chunk_boundaries_crlf_and_comments() {
        let mut parser = SseParser::new();
        let mut events = Vec::new();
        events.extend(parser.push_bytes(b": keep-alive\r\n\r\nevent: token_del"));
        events.extend(parser.push_bytes(b"ta\r\ndata: {\"type\":\"token_delta\","));
        events.extend(parser.push_bytes(b"\"turn\":1,\"delta\":\"hi\"}\r\n\r\n"));
        assert_eq!(events.len(), 1);
        let parsed: StreamEvent = serde_json::from_str(&events[0]).unwrap();
        assert_eq!(
            parsed,
            StreamEvent::TokenDelta {
                turn: 1,
                delta: "hi".to_string()
            }
        );
    }

    #[test]
    fn sse_parser_joins_multiline_data_and_flushes_eof() {
        let mut parser = SseParser::new();
        let mut events = parser.push_bytes(b"data: line1\ndata: line2\n\ndata: trailing");
        events.extend(parser.finish());
        assert_eq!(events, vec!["line1\nline2", "trailing"]);
    }
}
