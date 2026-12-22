use std::io::Write;

use futures_util::StreamExt;
use thiserror::Error;

use crate::client::{ClientError, GatewayClient};
use crate::events::StreamEvent;

#[derive(Debug, Error)]
pub enum HeadlessError {
    #[error(transparent)]
    Client(#[from] ClientError),
    #[error("i/o error: {0}")]
    Io(#[from] std::io::Error),
    #[error("session error: {0}")]
    SessionError(String),
    #[error("event stream closed before session completed")]
    StreamClosed,
}

pub async fn run_headless(client: &GatewayClient, task: &str) -> Result<(), HeadlessError> {
    let mut stdout = std::io::stdout();
    run_headless_inner(client, task, &mut stdout, true).await
}

pub async fn run_headless_with_writer<W: Write>(
    client: &GatewayClient,
    task: &str,
    writer: &mut W,
) -> Result<(), HeadlessError> {
    run_headless_inner(client, task, writer, false).await
}

async fn run_headless_inner<W: Write>(
    client: &GatewayClient,
    task: &str,
    writer: &mut W,
    handle_signals: bool,
) -> Result<(), HeadlessError> {
    let session = client.create_session(None).await?;
    let mut stream = client.connect_stream(&session).await?;
    client.submit_message(&session.session_id, task).await?;

    let mut in_token_stream = false;
    let mut cancel_sent = false;

    loop {
        let next_item = if handle_signals {
            tokio::select! {
                item = stream.next() => item,
                sig = tokio::signal::ctrl_c() => {
                    if sig.is_ok() {
                        if cancel_sent {
                            return Ok(());
                        }
                        cancel_sent = true;
                        if in_token_stream {
                            writeln!(writer)?;
                            in_token_stream = false;
                        }
                        writeln!(writer, "[cancel] requesting cancellation...")?;
                        writer.flush()?;
                        let _ = client.cancel_session(&session.session_id).await;
                    }
                    continue;
                }
            }
        } else {
            stream.next().await
        };

        let Some(item) = next_item else {
            return Err(HeadlessError::StreamClosed);
        };

        let event = item?;
        match event {
            StreamEvent::TokenDelta { delta, .. } => {
                write!(writer, "{delta}")?;
                writer.flush()?;
                in_token_stream = !delta.ends_with('\n');
            }
            StreamEvent::ToolStart { tool, command, .. } => {
                if in_token_stream {
                    writeln!(writer)?;
                    in_token_stream = false;
                }
                writeln!(writer, "[tool:{tool}] $ {command}")?;
                writer.flush()?;
            }
            StreamEvent::ToolOutput { stream, chunk, .. } => {
                if stream == "stderr" {
                    for line in chunk.lines() {
                        writeln!(writer, "  [stderr] {line}")?;
                    }
                } else {
                    for line in chunk.lines() {
                        writeln!(writer, "  | {line}")?;
                    }
                }
                writer.flush()?;
            }
            StreamEvent::ToolEnd {
                exit_code,
                timed_out,
                cancelled,
                truncated,
                duration_ms,
                ..
            } => {
                let status = if cancelled {
                    "cancelled".to_string()
                } else if timed_out {
                    "timed_out".to_string()
                } else {
                    format!("exit={}", exit_code.unwrap_or(-1))
                };
                let trunc = if truncated { " truncated=true" } else { "" };
                writeln!(
                    writer,
                    "[tool:end] {status} duration={duration_ms}ms{trunc}"
                )?;
                writer.flush()?;
            }
            StreamEvent::Meter {
                turn,
                context_tokens,
                input_tokens,
                cached_tokens,
                output_tokens,
                cost_usd,
                elapsed_s,
                line,
                ..
            } => {
                if in_token_stream {
                    writeln!(writer)?;
                    in_token_stream = false;
                }
                if !line.trim().is_empty() {
                    writeln!(writer, "[meter] {line}")?;
                } else {
                    writeln!(
                        writer,
                        "[meter] turn={turn} ctx={context_tokens} in={input_tokens} cached={cached_tokens} out={output_tokens} cost=${cost_usd:.4} elapsed={elapsed_s:.1}s"
                    )?;
                }
                writer.flush()?;
            }
            StreamEvent::TranscriptEdited {
                turn,
                message_count,
                reverted,
                reason,
                ..
            } => {
                if in_token_stream {
                    writeln!(writer)?;
                    in_token_stream = false;
                }
                let reason_str = reason
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .map(|r| format!(" reason={r}"))
                    .unwrap_or_default();
                writeln!(
                    writer,
                    "[transcript] turn={turn} messages={message_count} reverted={reverted}{reason_str}"
                )?;
                writer.flush()?;
            }
            StreamEvent::Done {
                stop_reason,
                turns,
                total_cost_usd,
                ..
            } => {
                if in_token_stream {
                    writeln!(writer)?;
                }
                writeln!(
                    writer,
                    "[done] stop_reason={stop_reason} turns={turns} cost=${total_cost_usd:.4}"
                )?;
                writer.flush()?;
                return Ok(());
            }
            StreamEvent::Error { message } => {
                if in_token_stream {
                    writeln!(writer)?;
                }
                writeln!(writer, "[error] {message}")?;
                writer.flush()?;
                return Err(HeadlessError::SessionError(message));
            }
        }
    }
}
