use crate::events::StreamEvent;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SessionStatus {
    Idle,
    Running,
    Cancelling,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolOutputChunk {
    pub stream: String,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ToolStatus {
    Running,
    Finished {
        exit_code: Option<i32>,
        timed_out: bool,
        cancelled: bool,
        truncated: bool,
        output_path: Option<String>,
        duration_ms: u64,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub enum TranscriptItem {
    UserMessage(String),
    AssistantText {
        turn: u32,
        text: String,
    },
    ToolBlock {
        turn: u32,
        call_id: String,
        tool: String,
        command: String,
        timeout_s: u64,
        output: Vec<ToolOutputChunk>,
        status: ToolStatus,
    },
    TranscriptEdited {
        turn: u32,
        message_count: usize,
        reverted: bool,
        reason: Option<String>,
        previous_sha256: String,
        new_sha256: String,
    },
    TurnDone {
        stop_reason: String,
        turns: u32,
        total_cost_usd: f64,
        result_path: Option<String>,
    },
    ErrorNotice(String),
}

#[derive(Debug, Clone, PartialEq)]
pub struct MeterSnapshot {
    pub turn: u32,
    pub context_tokens: u64,
    pub context_window: Option<u64>,
    pub input_tokens: u64,
    pub cached_tokens: u64,
    pub output_tokens: u64,
    pub cost_usd: f64,
    pub elapsed_s: f64,
    pub line: String,
}

#[derive(Debug)]
pub struct AppState {
    pub gateway_url: String,
    pub session_id: String,
    pub stream_connected: bool,
    pub status: SessionStatus,
    pub items: Vec<TranscriptItem>,
    pub meter: Option<MeterSnapshot>,
    pub input: String,
    pub cursor_pos: usize,
    pub scroll_offset: u16,
    pub auto_scroll: bool,
    pub last_max_scroll: u16,
    pub last_viewport_height: u16,
    pub tick: u64,
}

impl AppState {
    pub fn new(gateway_url: String, session_id: String) -> Self {
        Self {
            gateway_url,
            session_id,
            stream_connected: false,
            status: SessionStatus::Idle,
            items: Vec::new(),
            meter: None,
            input: String::new(),
            cursor_pos: 0,
            scroll_offset: 0,
            auto_scroll: true,
            last_max_scroll: 0,
            last_viewport_height: 10,
            tick: 0,
        }
    }

    pub fn is_busy(&self) -> bool {
        matches!(
            self.status,
            SessionStatus::Running | SessionStatus::Cancelling
        )
    }

    pub fn push_user_message(&mut self, text: String) {
        self.items.push(TranscriptItem::UserMessage(text));
        self.status = SessionStatus::Running;
        self.auto_scroll = true;
    }

    pub fn push_error(&mut self, message: String) {
        self.items.push(TranscriptItem::ErrorNotice(message));
        self.status = SessionStatus::Error;
        self.auto_scroll = true;
    }

    pub fn apply_event(&mut self, event: StreamEvent) {
        match event {
            StreamEvent::TokenDelta { turn, delta } => {
                if self.status == SessionStatus::Idle {
                    self.status = SessionStatus::Running;
                }
                if let Some(TranscriptItem::AssistantText {
                    turn: last_turn,
                    text,
                }) = self.items.last_mut()
                {
                    if *last_turn == turn {
                        text.push_str(&delta);
                        return;
                    }
                }
                self.items
                    .push(TranscriptItem::AssistantText { turn, text: delta });
            }
            StreamEvent::ToolStart {
                turn,
                call_id,
                tool,
                command,
                timeout_s,
            } => {
                if self.status == SessionStatus::Idle {
                    self.status = SessionStatus::Running;
                }
                self.items.push(TranscriptItem::ToolBlock {
                    turn,
                    call_id,
                    tool,
                    command,
                    timeout_s,
                    output: Vec::new(),
                    status: ToolStatus::Running,
                });
            }
            StreamEvent::ToolOutput {
                call_id,
                stream,
                chunk,
                ..
            } => {
                if let Some(TranscriptItem::ToolBlock { output, .. }) =
                    self.items.iter_mut().rev().find(|item| {
                        matches!(item, TranscriptItem::ToolBlock { call_id: id, .. } if id == &call_id)
                    })
                {
                    if let Some(last) = output.last_mut() {
                        if last.stream == stream {
                            last.text.push_str(&chunk);
                            return;
                        }
                    }
                    output.push(ToolOutputChunk {
                        stream,
                        text: chunk,
                    });
                }
            }
            StreamEvent::ToolEnd {
                call_id,
                exit_code,
                timed_out,
                cancelled,
                truncated,
                output_path,
                duration_ms,
                ..
            } => {
                if let Some(TranscriptItem::ToolBlock { status, .. }) =
                    self.items.iter_mut().rev().find(|item| {
                        matches!(item, TranscriptItem::ToolBlock { call_id: id, .. } if id == &call_id)
                    })
                {
                    *status = ToolStatus::Finished {
                        exit_code,
                        timed_out,
                        cancelled,
                        truncated,
                        output_path,
                        duration_ms,
                    };
                }
            }
            StreamEvent::Meter {
                turn,
                context_tokens,
                context_window,
                input_tokens,
                cached_tokens,
                output_tokens,
                cost_usd,
                elapsed_s,
                line,
            } => {
                self.meter = Some(MeterSnapshot {
                    turn,
                    context_tokens,
                    context_window,
                    input_tokens,
                    cached_tokens,
                    output_tokens,
                    cost_usd,
                    elapsed_s,
                    line,
                });
            }
            StreamEvent::TranscriptEdited {
                turn,
                previous_sha256,
                new_sha256,
                message_count,
                reverted,
                reason,
            } => {
                self.items.push(TranscriptItem::TranscriptEdited {
                    turn,
                    message_count,
                    reverted,
                    reason,
                    previous_sha256,
                    new_sha256,
                });
            }
            StreamEvent::Done {
                stop_reason,
                turns,
                total_cost_usd,
                result_path,
            } => {
                self.status = SessionStatus::Idle;
                self.items.push(TranscriptItem::TurnDone {
                    stop_reason,
                    turns,
                    total_cost_usd,
                    result_path,
                });
            }
            StreamEvent::Error { message } => {
                self.status = SessionStatus::Error;
                self.items.push(TranscriptItem::ErrorNotice(message));
            }
        }
    }

    pub fn insert_char(&mut self, c: char) {
        let byte_idx = self.char_to_byte_idx(self.cursor_pos);
        self.input.insert(byte_idx, c);
        self.cursor_pos += 1;
    }

    pub fn backspace(&mut self) {
        if self.cursor_pos == 0 {
            return;
        }
        let start = self.char_to_byte_idx(self.cursor_pos - 1);
        let end = self.char_to_byte_idx(self.cursor_pos);
        self.input.replace_range(start..end, "");
        self.cursor_pos -= 1;
    }

    pub fn delete_char(&mut self) {
        let len = self.input.chars().count();
        if self.cursor_pos >= len {
            return;
        }
        let start = self.char_to_byte_idx(self.cursor_pos);
        let end = self.char_to_byte_idx(self.cursor_pos + 1);
        self.input.replace_range(start..end, "");
    }

    pub fn move_cursor_left(&mut self) {
        self.cursor_pos = self.cursor_pos.saturating_sub(1);
    }

    pub fn move_cursor_right(&mut self) {
        let len = self.input.chars().count();
        if self.cursor_pos < len {
            self.cursor_pos += 1;
        }
    }

    pub fn move_cursor_home(&mut self) {
        self.cursor_pos = 0;
    }

    pub fn move_cursor_end(&mut self) {
        self.cursor_pos = self.input.chars().count();
    }

    pub fn clear_input(&mut self) {
        self.input.clear();
        self.cursor_pos = 0;
    }

    pub fn take_input(&mut self) -> String {
        self.cursor_pos = 0;
        std::mem::take(&mut self.input)
    }

    fn page_step(&self) -> u16 {
        self.last_viewport_height.saturating_sub(2).max(4)
    }

    pub fn scroll_page_up(&mut self) {
        self.auto_scroll = false;
        self.scroll_offset = self.scroll_offset.saturating_sub(self.page_step());
    }

    pub fn scroll_page_down(&mut self) {
        let next = self
            .scroll_offset
            .saturating_add(self.page_step())
            .min(self.last_max_scroll);
        self.scroll_offset = next;
        if next >= self.last_max_scroll {
            self.auto_scroll = true;
        }
    }

    pub fn scroll_up_line(&mut self) {
        self.auto_scroll = false;
        self.scroll_offset = self.scroll_offset.saturating_sub(1);
    }

    pub fn scroll_down_line(&mut self) {
        let next = self
            .scroll_offset
            .saturating_add(1)
            .min(self.last_max_scroll);
        self.scroll_offset = next;
        if next >= self.last_max_scroll {
            self.auto_scroll = true;
        }
    }

    fn char_to_byte_idx(&self, char_idx: usize) -> usize {
        self.input
            .char_indices()
            .nth(char_idx)
            .map(|(i, _)| i)
            .unwrap_or(self.input.len())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reducer_groups_tokens_and_updates_tool_blocks() {
        let mut app = AppState::new("http://gw".into(), "sess-123".into());
        app.push_user_message("run tests".into());
        app.apply_event(StreamEvent::TokenDelta {
            turn: 1,
            delta: "Hello ".into(),
        });
        app.apply_event(StreamEvent::TokenDelta {
            turn: 1,
            delta: "world".into(),
        });
        app.apply_event(StreamEvent::ToolStart {
            turn: 1,
            call_id: "c1".into(),
            tool: "bash".into(),
            command: "echo hi".into(),
            timeout_s: 30,
        });
        app.apply_event(StreamEvent::ToolOutput {
            turn: 1,
            call_id: "c1".into(),
            stream: "stdout".into(),
            chunk: "hi\n".into(),
        });
        app.apply_event(StreamEvent::ToolEnd {
            turn: 1,
            call_id: "c1".into(),
            exit_code: Some(0),
            timed_out: false,
            cancelled: false,
            truncated: false,
            output_path: None,
            duration_ms: 12,
        });
        app.apply_event(StreamEvent::Done {
            stop_reason: "completed".into(),
            turns: 1,
            total_cost_usd: 0.001,
            result_path: None,
        });

        assert_eq!(app.status, SessionStatus::Idle);
        assert_eq!(app.items.len(), 4);
        assert_eq!(
            app.items[1],
            TranscriptItem::AssistantText {
                turn: 1,
                text: "Hello world".into()
            }
        );
        match &app.items[2] {
            TranscriptItem::ToolBlock { output, status, .. } => {
                assert_eq!(output.len(), 1);
                assert_eq!(output[0].text, "hi\n");
                assert!(matches!(
                    status,
                    ToolStatus::Finished {
                        exit_code: Some(0),
                        duration_ms: 12,
                        ..
                    }
                ));
            }
            other => panic!("expected tool block, got {other:?}"),
        }
    }

    #[test]
    fn input_editing_handles_utf8_and_scrolling() {
        let mut app = AppState::new("http://gw".into(), "s".into());
        app.insert_char('a');
        app.insert_char('é');
        app.insert_char('z');
        app.move_cursor_left();
        app.backspace();
        assert_eq!(app.input, "az");
        assert_eq!(app.cursor_pos, 1);

        app.last_max_scroll = 30;
        app.last_viewport_height = 10;
        app.scroll_offset = 30;
        app.scroll_page_up();
        assert!(!app.auto_scroll);
        assert_eq!(app.scroll_offset, 22);
        app.scroll_page_down();
        assert!(app.auto_scroll);
        assert_eq!(app.scroll_offset, 30);
    }
}
