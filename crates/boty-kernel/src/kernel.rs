use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

use serde::{Deserialize, Serialize};
use thiserror::Error;
use tokio_util::sync::CancellationToken;

use crate::bash::{clamp_timeout_s, run_bash, BashRequest};
use crate::config::{ApiMode, Mode, RunConfig};
use crate::edit::{apply_edit, EditRequest};
use crate::events::KernelEvent;
use crate::llm::{LlmClient, LlmError};
use crate::pricing::{calculate_cost_usd, lookup_model_price};
use crate::telemetry::{
    edit_call_attributes, env_or, model_call_attributes, record_model_call_error, resolve_head_sha,
    resolve_trace_id, tool_call_attributes, RunTrace, Telemetry,
};
use crate::transcript::{Message, SyncOutcome, TranscriptError, TranscriptStore};

pub const SYSTEM_PROMPT_TEMPLATE: &str = include_str!("../prompts/system.md");

pub fn render_system_prompt(transcript_path: &Path) -> String {
    SYSTEM_PROMPT_TEMPLATE.replace("{transcript_path}", &transcript_path.display().to_string())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RunMeta {
    pub session_id: String,
    pub model: String,
    pub api_mode: ApiMode,
    pub turns: u32,
    pub total_input_tokens: u64,
    pub total_cached_tokens: u64,
    pub total_output_tokens: u64,
    pub total_cost_usd: f64,
    /// Sum of the HF router's own `usage.cost` values, when the provider reports them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_hf_cost_usd: Option<f64>,
    /// cached input tokens / total input tokens for the whole run.
    #[serde(default)]
    pub cache_hit_rate: f64,
    pub elapsed_s: f64,
    pub status: String,
    pub stop_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trace_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct RunOutput {
    pub meta: RunMeta,
    pub final_response: String,
    pub result_path: PathBuf,
}

#[derive(Debug, Error)]
pub enum KernelError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("transcript error: {0}")]
    Transcript(#[from] TranscriptError),
    #[error("LLM error: {0}")]
    Llm(#[from] LlmError),
    #[error("config error: {0}")]
    Config(#[from] crate::config::ConfigError),
}

#[derive(Debug, Deserialize)]
struct BashToolArgs {
    command: String,
    #[serde(default)]
    timeout_s: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct EditToolArgs {
    path: String,
    #[serde(default)]
    old_string: Option<String>,
    #[serde(default)]
    new_string: Option<String>,
    #[serde(default)]
    create: bool,
    #[serde(default)]
    content: Option<String>,
    #[serde(default)]
    diff: Option<String>,
}

pub struct MeterSnapshot {
    pub turn: u32,
    pub context_tokens: u64,
    pub context_window: Option<u64>,
    pub input_tokens: u64,
    pub cached_tokens: u64,
    pub output_tokens: u64,
    pub cost_usd: f64,
    pub hf_cost_usd: Option<f64>,
    pub cache_hit_rate: f64,
    pub elapsed_s: f64,
}

pub fn format_meter_line(m: &MeterSnapshot) -> String {
    let ctx = match m.context_window {
        Some(win) => format!("{}/{win}", m.context_tokens),
        None => format!("{}", m.context_tokens),
    };
    let hf = match m.hf_cost_usd {
        Some(c) => format!(" hf_cost=${c:.6}"),
        None => String::new(),
    };
    format!(
        "[meter] turn={} ctx={ctx} in={} cached={} out={} cost=${:.6}{hf} cache_hit_rate={:.4} elapsed={:.1}s",
        m.turn,
        m.input_tokens,
        m.cached_tokens,
        m.output_tokens,
        m.cost_usd,
        m.cache_hit_rate,
        m.elapsed_s
    )
}

/// Rough prompt token estimate (4 characters per token) used for the
/// worst-case cost check that runs BEFORE every model call.
pub fn estimate_prompt_tokens(messages: &[Message]) -> u64 {
    let chars: usize = messages
        .iter()
        .map(|m| {
            let content = m.content.as_deref().unwrap_or("").len();
            let calls: usize = m
                .tool_calls
                .as_ref()
                .map(|tcs| {
                    tcs.iter()
                        .map(|tc| tc.function.name.len() + tc.function.arguments.len())
                        .sum()
                })
                .unwrap_or(0);
            content + calls + m.role.len()
        })
        .sum();
    (chars as u64).div_ceil(4)
}

/// Worst-case USD cost of one model call: prompt tokens at the input price
/// plus `max_tokens` at the output price. `None` when the model is unpriced.
pub fn worst_case_call_cost_usd(
    model: &str,
    prompt_tokens: u64,
    max_tokens: u32,
    custom_override: Option<crate::pricing::ModelPrice>,
) -> Option<f64> {
    let price = lookup_model_price(model, custom_override)?;
    Some(
        (prompt_tokens as f64 / 1_000_000.0) * price.input_per_million
            + (max_tokens as f64 / 1_000_000.0) * price.output_per_million,
    )
}

pub struct Kernel {
    llm: LlmClient,
    telemetry: Option<Telemetry>,
}

impl Default for Kernel {
    fn default() -> Self {
        Self::new()
    }
}

impl Kernel {
    pub fn new() -> Self {
        Self {
            llm: LlmClient::new(),
            telemetry: None,
        }
    }

    /// Use a pre-built telemetry handle instead of resolving one from the
    /// environment (used by the CLI so the `tracing` bridge and the kernel
    /// share a single exporter).
    pub fn with_telemetry(mut self, telemetry: Telemetry) -> Self {
        self.telemetry = Some(telemetry);
        self
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn run_task<E>(
        &self,
        session_id: impl Into<String>,
        session_dir: &Path,
        workdir: &Path,
        config: &RunConfig,
        user_task: &str,
        cancel: CancellationToken,
        on_event: E,
    ) -> Result<RunOutput, KernelError>
    where
        E: Fn(KernelEvent) + Send + Sync + 'static,
    {
        let session_id = session_id.into();
        let telemetry = match &self.telemetry {
            Some(t) => t.clone(),
            None => Telemetry::from_env().await,
        };
        let head_sha = resolve_head_sha(workdir);
        let mut trace = RunTrace::start(
            telemetry.clone(),
            resolve_trace_id(),
            vec![
                opentelemetry::KeyValue::new("ticket.id", env_or("BOTY_TICKET_ID", &session_id)),
                opentelemetry::KeyValue::new("run.id", env_or("BOTY_RUN_ID", &session_id)),
                opentelemetry::KeyValue::new("git.head_sha", head_sha.clone()),
            ],
        );
        let trace_id_hex = trace.trace_id_hex();

        let result = self
            .run_task_inner(
                session_id,
                session_dir,
                workdir,
                config,
                user_task,
                cancel,
                on_event,
                &trace,
                &trace_id_hex,
            )
            .await;

        let final_status = match &result {
            Ok(out) => out.meta.status.clone(),
            Err(_) => "error".to_string(),
        };
        // Re-read the head sha at finish: the run may have committed.
        trace.set_attribute(opentelemetry::KeyValue::new(
            "git.head_sha",
            resolve_head_sha(workdir),
        ));
        trace.end(&final_status);
        telemetry.shutdown().await;
        result
    }

    #[allow(clippy::too_many_arguments)]
    async fn run_task_inner<E>(
        &self,
        session_id: String,
        session_dir: &Path,
        workdir: &Path,
        config: &RunConfig,
        user_task: &str,
        cancel: CancellationToken,
        on_event: E,
        trace: &RunTrace,
        trace_id_hex: &str,
    ) -> Result<RunOutput, KernelError>
    where
        E: Fn(KernelEvent) + Send + Sync + 'static,
    {
        let on_event = Arc::new(on_event);
        let started = Instant::now();

        let state_dir = session_dir.join(".state");
        let log_dir = session_dir.join("log");
        let outputs_dir = log_dir.join("outputs");
        std::fs::create_dir_all(&state_dir)?;
        std::fs::create_dir_all(&outputs_dir)?;

        let meta_path = state_dir.join("meta.json");
        let result_path = log_dir.join("result.md");

        let mut store = TranscriptStore::new(session_dir)?;
        let mut messages = match store.load_existing()? {
            Some(existing) => existing,
            None => vec![Message::system(render_system_prompt(
                store.transcript_path(),
            ))],
        };

        messages.push(Message::user(user_task));
        store.persist_good(&messages)?;

        let mut meta = load_or_init_meta(&meta_path, &session_id, config);
        meta.status = "running".to_string();
        meta.stop_reason = None;
        meta.trace_id = Some(trace_id_hex.to_string());
        write_meta(&meta_path, &meta)?;

        let mut last_assistant_text = String::new();
        // Largest router-billed cost seen for a single call so far. The
        // worst-case check before each call must not assume the next call is
        // cheaper than what the router has actually been billing us.
        let mut max_billed_call_usd = 0.0_f64;

        loop {
            if cancel.is_cancelled() {
                return finish_run(
                    &meta_path,
                    &result_path,
                    &mut meta,
                    started,
                    "cancelled",
                    "cancelled",
                    &last_assistant_text,
                    &on_event,
                    trace,
                )
                .await;
            }

            if meta.turns >= config.max_turns {
                return finish_run(
                    &meta_path,
                    &result_path,
                    &mut meta,
                    started,
                    "stopped",
                    "max_turns",
                    &last_assistant_text,
                    &on_event,
                    trace,
                )
                .await;
            }

            if let Some(cap) = config.max_cost_usd {
                if meta.total_cost_usd >= cap {
                    return finish_run(
                        &meta_path,
                        &result_path,
                        &mut meta,
                        started,
                        "stopped",
                        "max_cost_usd",
                        &last_assistant_text,
                        &on_event,
                        trace,
                    )
                    .await;
                }
            }

            let turn = meta.turns + 1;
            // The turn span starts BEFORE any work in this turn so its duration
            // is real, and is ended explicitly at the end of the turn.
            let mut turn_span = trace.turn_span(turn);

            let edited_info = match store.sync_before_llm_call(&mut messages)? {
                SyncOutcome::Unchanged => None,
                SyncOutcome::Adopted {
                    previous_sha256,
                    new_sha256,
                    message_count,
                } => {
                    on_event(KernelEvent::TranscriptEdited {
                        turn,
                        previous_sha256: previous_sha256.clone(),
                        new_sha256: new_sha256.clone(),
                        message_count,
                        reverted: false,
                        reason: None,
                    });
                    Some((previous_sha256, new_sha256))
                }
                SyncOutcome::RevertedInvalid {
                    previous_sha256,
                    bad_sha256,
                    reason,
                } => {
                    on_event(KernelEvent::TranscriptEdited {
                        turn,
                        previous_sha256,
                        new_sha256: bad_sha256,
                        message_count: messages.len(),
                        reverted: true,
                        reason: Some(reason.clone()),
                    });
                    messages.push(Message::user(format!(
                        "[kernel] Invalid edit to transcript.json ({reason}). Reverted to .state/transcript.last_good.json. Please continue."
                    )));
                    store.persist_good(&messages)?;
                    None
                }
            };

            // Worst-case check BEFORE the call: prompt tokens at the input
            // price plus max_tokens (default 32_000) at the output price.
            // An unpriced model has no worst case, so a cost cap cannot be
            // enforced: refuse the call instead of sending it blind.
            if let Some(cap) = config.max_cost_usd {
                let prompt_tokens = estimate_prompt_tokens(&messages);
                let max_tokens = config.resolved_max_tokens();
                let worst = worst_case_call_cost_usd(
                    &config.model,
                    prompt_tokens,
                    max_tokens,
                    config.pricing,
                );
                let over_cap = match worst {
                    // The next call can cost at least as much as the router has
                    // billed for a call so far, so the worst case is the larger
                    // of the price-table worst case and the observed billed cost.
                    Some(worst) => meta.total_cost_usd + worst.max(max_billed_call_usd) > cap,
                    None => true,
                };
                if over_cap {
                    return finish_run(
                        &meta_path,
                        &result_path,
                        &mut meta,
                        started,
                        "stopped",
                        "max_cost_usd",
                        &last_assistant_text,
                        &on_event,
                        trace,
                    )
                    .await;
                }
            }

            let model_started = Instant::now();
            let prompt_text = render_prompt_for_trace(&messages);
            // Start the model_call span BEFORE the request so its duration is
            // real (not ~0 ms) and a failed call still gets a span.
            let mut model_span = turn_span.model_call_span(trace.telemetry().tracer());
            let resp = match self
                .call_llm_with_stream(config, &messages, turn, cancel.clone(), &on_event)
                .await
            {
                Ok(r) => r,
                Err(LlmError::ProviderRejected { status, body }) if edited_info.is_some() => {
                    let (prev_sha, bad_sha) = edited_info.unwrap_or_default();
                    let reason =
                        format!("provider rejected edited transcript (HTTP {status}): {body}");
                    messages = store.revert_to_last_good()?;
                    on_event(KernelEvent::TranscriptEdited {
                        turn,
                        previous_sha256: prev_sha,
                        new_sha256: bad_sha,
                        message_count: messages.len(),
                        reverted: true,
                        reason: Some(reason.clone()),
                    });
                    messages.push(Message::user(format!(
                        "[kernel] {reason}. Reverted to .state/transcript.last_good.json. Please continue."
                    )));
                    store.persist_good(&messages)?;

                    match self
                        .call_llm_with_stream(config, &messages, turn, cancel.clone(), &on_event)
                        .await
                    {
                        Ok(r) => r,
                        Err(LlmError::Cancelled) => {
                            record_model_call_error(
                                &mut model_span,
                                &config.model,
                                model_started.elapsed().as_millis() as u64,
                                &prompt_text,
                                "request cancelled",
                            );
                            return finish_run(
                                &meta_path,
                                &result_path,
                                &mut meta,
                                started,
                                "cancelled",
                                "cancelled",
                                &last_assistant_text,
                                &on_event,
                                trace,
                            )
                            .await;
                        }
                        Err(err) => {
                            record_model_call_error(
                                &mut model_span,
                                &config.model,
                                model_started.elapsed().as_millis() as u64,
                                &prompt_text,
                                &err.to_string(),
                            );
                            return fail_run(&meta_path, &mut meta, started, err, &on_event, trace)
                                .await;
                        }
                    }
                }
                Err(LlmError::Cancelled) => {
                    record_model_call_error(
                        &mut model_span,
                        &config.model,
                        model_started.elapsed().as_millis() as u64,
                        &prompt_text,
                        "request cancelled",
                    );
                    return finish_run(
                        &meta_path,
                        &result_path,
                        &mut meta,
                        started,
                        "cancelled",
                        "cancelled",
                        &last_assistant_text,
                        &on_event,
                        trace,
                    )
                    .await;
                }
                Err(err) => {
                    record_model_call_error(
                        &mut model_span,
                        &config.model,
                        model_started.elapsed().as_millis() as u64,
                        &prompt_text,
                        &err.to_string(),
                    );
                    return fail_run(&meta_path, &mut meta, started, err, &on_event, trace).await;
                }
            };

            let model_latency_ms = model_started.elapsed().as_millis() as u64;
            let computed_cost_usd = calculate_cost_usd(&config.model, resp.usage, config.pricing);
            // A call is charged at max(billed, computed): the router-reported
            // cost is what we actually pay, and the price table is the floor.
            let billed_cost_usd = resp.usage.hf_cost_usd.unwrap_or(0.0);
            let turn_cost_usd = computed_cost_usd.max(billed_cost_usd);
            if billed_cost_usd > max_billed_call_usd {
                max_billed_call_usd = billed_cost_usd;
            }
            {
                let response_text = resp.content.clone().unwrap_or_default();
                for kv in model_call_attributes(
                    &config.model,
                    resp.usage.input_tokens,
                    resp.usage.output_tokens,
                    resp.usage.cached_tokens,
                    turn_cost_usd,
                    model_latency_ms,
                    resp.finish_reason.as_deref(),
                    &prompt_text,
                    &response_text,
                ) {
                    opentelemetry::trace::Span::set_attribute(&mut model_span, kv);
                }
                opentelemetry::trace::Span::end(&mut model_span);
            }

            meta.turns = turn;
            meta.total_input_tokens += resp.usage.input_tokens;
            meta.total_cached_tokens += resp.usage.cached_tokens;
            meta.total_output_tokens += resp.usage.output_tokens;
            meta.total_cost_usd += turn_cost_usd;
            if let Some(hf_cost) = resp.usage.hf_cost_usd {
                meta.total_hf_cost_usd = Some(meta.total_hf_cost_usd.unwrap_or(0.0) + hf_cost);
            }
            meta.cache_hit_rate = if meta.total_input_tokens == 0 {
                0.0
            } else {
                meta.total_cached_tokens as f64 / meta.total_input_tokens as f64
            };
            meta.elapsed_s = started.elapsed().as_secs_f64();

            if let Some(text) = &resp.content {
                last_assistant_text = text.clone();
            }

            messages.push(Message::assistant(
                resp.content.clone(),
                if resp.tool_calls.is_empty() {
                    None
                } else {
                    Some(resp.tool_calls.clone())
                },
            ));

            let meter = MeterSnapshot {
                turn,
                context_tokens: resp.usage.input_tokens,
                context_window: config.context_window,
                input_tokens: meta.total_input_tokens,
                cached_tokens: meta.total_cached_tokens,
                output_tokens: meta.total_output_tokens,
                cost_usd: meta.total_cost_usd,
                hf_cost_usd: resp.usage.hf_cost_usd,
                cache_hit_rate: meta.cache_hit_rate,
                elapsed_s: meta.elapsed_s,
            };
            let meter_line = format_meter_line(&meter);

            on_event(KernelEvent::Meter {
                turn,
                context_tokens: resp.usage.input_tokens,
                context_window: config.context_window,
                input_tokens: meta.total_input_tokens,
                cached_tokens: meta.total_cached_tokens,
                output_tokens: meta.total_output_tokens,
                cost_usd: meta.total_cost_usd,
                hf_cost_usd: resp.usage.hf_cost_usd,
                cache_hit_rate: meta.cache_hit_rate,
                elapsed_s: meta.elapsed_s,
                line: meter_line.clone(),
            });

            if resp.tool_calls.is_empty() {
                store.persist_good(&messages)?;
                return finish_run(
                    &meta_path,
                    &result_path,
                    &mut meta,
                    started,
                    "completed",
                    "completed",
                    &last_assistant_text,
                    &on_event,
                    trace,
                )
                .await;
            }

            // Persist transcript before running bash so commands inspecting
            // `{transcript_path}` see the up-to-date conversation.
            store.persist_good(&messages)?;

            let mut was_cancelled = false;
            let mut tool_messages = Vec::with_capacity(resp.tool_calls.len());

            let mode = config.resolved_mode()?;
            for tc in &resp.tool_calls {
                if tc.function.name == "edit" && mode == Mode::Standard {
                    let msg = run_edit_tool_call(tc, turn, workdir, &turn_span, trace, &on_event);
                    tool_messages.push(msg);
                    continue;
                }
                if tc.function.name != "bash" {
                    let available = crate::llm::tool_names(mode).join(", ");
                    tool_messages.push(Message::tool(
                        tc.id.clone(),
                        tc.function.name.clone(),
                        format!(
                            "[kernel] unknown tool '{}'; available tools: {available}",
                            tc.function.name
                        ),
                    ));
                    continue;
                }

                let parsed_args: Result<BashToolArgs, _> =
                    serde_json::from_str(&tc.function.arguments);
                let args = match parsed_args {
                    Ok(a) => a,
                    Err(e) => {
                        tool_messages.push(Message::tool(
                            tc.id.clone(),
                            "bash",
                            format!("[kernel] invalid bash tool arguments: {e}"),
                        ));
                        continue;
                    }
                };

                let effective_timeout = clamp_timeout_s(args.timeout_s, config.default_timeout_s);
                on_event(KernelEvent::ToolStart {
                    turn,
                    call_id: tc.id.clone(),
                    tool: "bash".to_string(),
                    command: args.command.clone(),
                    timeout_s: effective_timeout,
                });

                let event_cb = Arc::clone(&on_event);
                let call_id_for_cb = tc.id.clone();
                let command_for_span = args.command.clone();
                // Start the tool_call span BEFORE the command runs so its
                // duration is real (not ~0 ms).
                let mut tool_span = turn_span.tool_call_span(trace.telemetry().tracer());
                let bash_res = run_bash(
                    BashRequest {
                        call_id: tc.id.clone(),
                        turn,
                        command: args.command,
                        timeout_s: Some(effective_timeout),
                    },
                    workdir,
                    session_dir,
                    config.default_timeout_s,
                    config.max_output_bytes,
                    cancel.clone(),
                    move |stream, chunk| {
                        event_cb(KernelEvent::ToolOutput {
                            turn,
                            call_id: call_id_for_cb.clone(),
                            stream: stream.to_string(),
                            chunk: chunk.to_string(),
                        });
                    },
                )
                .await?;

                {
                    for kv in tool_call_attributes(
                        &command_for_span,
                        bash_res.exit_code,
                        bash_res.duration_ms,
                        &bash_res.stdout,
                        &bash_res.stderr,
                    ) {
                        opentelemetry::trace::Span::set_attribute(&mut tool_span, kv);
                    }
                    opentelemetry::trace::Span::end(&mut tool_span);
                }

                on_event(KernelEvent::ToolEnd {
                    turn,
                    call_id: tc.id.clone(),
                    exit_code: bash_res.exit_code,
                    timed_out: bash_res.timed_out,
                    cancelled: bash_res.cancelled,
                    truncated: bash_res.truncated,
                    output_path: bash_res
                        .output_path
                        .as_ref()
                        .map(|p| p.display().to_string()),
                    duration_ms: bash_res.duration_ms,
                });

                if bash_res.cancelled {
                    was_cancelled = true;
                }

                tool_messages.push(Message::tool(
                    tc.id.clone(),
                    "bash",
                    bash_res.formatted_output,
                ));
            }

            if let Some(last) = tool_messages.last_mut() {
                let existing = last.content.take().unwrap_or_default();
                last.content = Some(format!("{existing}\n{meter_line}"));
            }
            messages.extend(tool_messages);

            // If the model edited `transcript.json` during a bash tool call, keep
            // the edited file intact for the next turn's sync/validation while
            // updating `.state/transcript.last_good.json` as our rollback target.
            if store.is_disk_modified()? {
                store.persist_last_good_only(&messages)?;
            } else {
                store.persist_good(&messages)?;
            }

            meta.elapsed_s = started.elapsed().as_secs_f64();
            write_meta(&meta_path, &meta)?;

            if was_cancelled || cancel.is_cancelled() {
                return finish_run(
                    &meta_path,
                    &result_path,
                    &mut meta,
                    started,
                    "cancelled",
                    "cancelled",
                    &last_assistant_text,
                    &on_event,
                    trace,
                )
                .await;
            }

            if let Some(cap) = config.max_cost_usd {
                if meta.total_cost_usd >= cap {
                    return finish_run(
                        &meta_path,
                        &result_path,
                        &mut meta,
                        started,
                        "stopped",
                        "max_cost_usd",
                        &last_assistant_text,
                        &on_event,
                        trace,
                    )
                    .await;
                }
            }

            if meta.turns >= config.max_turns {
                return finish_run(
                    &meta_path,
                    &result_path,
                    &mut meta,
                    started,
                    "stopped",
                    "max_turns",
                    &last_assistant_text,
                    &on_event,
                    trace,
                )
                .await;
            }

            // End the turn span at the end of the turn (real duration).
            turn_span.end();
        }
    }

    async fn call_llm_with_stream<E>(
        &self,
        config: &RunConfig,
        messages: &[Message],
        turn: u32,
        cancel: CancellationToken,
        on_event: &Arc<E>,
    ) -> Result<crate::llm::LlmResponse, LlmError>
    where
        E: Fn(KernelEvent) + Send + Sync + 'static,
    {
        let cb = Arc::clone(on_event);
        self.llm
            .stream_completion(config, messages, cancel, move |delta| {
                cb(KernelEvent::TokenDelta {
                    turn,
                    delta: delta.to_string(),
                });
            })
            .await
    }
}

/// Run one `edit` tool call: parse args, apply the edit inside the workdir,
/// emit a `boty.edit_call` span (redacted on export) and return the tool
/// message for the transcript.
fn run_edit_tool_call<E>(
    tc: &crate::transcript::ToolCall,
    turn: u32,
    workdir: &Path,
    turn_span: &crate::telemetry::TurnSpan,
    trace: &RunTrace,
    on_event: &Arc<E>,
) -> Message
where
    E: Fn(KernelEvent) + Send + Sync + 'static,
{
    let started = Instant::now();
    let mut span = turn_span.edit_call_span(trace.telemetry().tracer());
    let parsed: Result<EditToolArgs, _> = serde_json::from_str(&tc.function.arguments);
    let args = match parsed {
        Ok(a) => a,
        Err(e) => {
            let outcome = format!("invalid_arguments: {e}");
            for kv in edit_call_attributes("edit", "", 0, &outcome) {
                opentelemetry::trace::Span::set_attribute(&mut span, kv);
            }
            opentelemetry::trace::Span::end(&mut span);
            return Message::tool(
                tc.id.clone(),
                "edit",
                format!("[kernel] invalid edit tool arguments: {e}"),
            );
        }
    };

    let name = if args.diff.is_some() {
        "diff"
    } else if args.create {
        "create"
    } else {
        "replace"
    };
    let request = EditRequest {
        path: args.path.clone(),
        old_string: args.old_string,
        new_string: args.new_string,
        create: args.create,
        content: args.content,
        diff: args.diff,
    };

    let result = apply_edit(workdir, &request);
    let (outcome, bytes_changed, body) = match &result {
        Ok(o) => (
            "ok".to_string(),
            o.bytes_changed,
            format!(
                "[kernel] edit ok: {} {} ({} bytes changed)",
                if o.created { "created" } else { "updated" },
                o.path.display(),
                o.bytes_changed
            ),
        ),
        Err(e) => (
            format!("error: {e}"),
            0usize,
            format!("[kernel] edit failed: {e}"),
        ),
    };

    for kv in edit_call_attributes(name, &args.path, bytes_changed, &outcome) {
        opentelemetry::trace::Span::set_attribute(&mut span, kv);
    }
    opentelemetry::trace::Span::end(&mut span);

    on_event(KernelEvent::ToolStart {
        turn,
        call_id: tc.id.clone(),
        tool: "edit".to_string(),
        command: format!("{name} {}", args.path),
        timeout_s: 0,
    });
    on_event(KernelEvent::ToolEnd {
        turn,
        call_id: tc.id.clone(),
        exit_code: if result.is_ok() { Some(0) } else { Some(1) },
        timed_out: false,
        cancelled: false,
        truncated: false,
        output_path: None,
        duration_ms: started.elapsed().as_millis() as u64,
    });

    Message::tool(tc.id.clone(), "edit", body)
}

/// Flatten the conversation into a single string for the `boty.prompt`
/// span attribute (redacted and trimmed by the telemetry layer).
fn render_prompt_for_trace(messages: &[Message]) -> String {
    let mut out = String::new();
    for m in messages {
        out.push_str(&m.role);
        out.push_str(": ");
        if let Some(content) = &m.content {
            out.push_str(content);
        }
        if let Some(tcs) = &m.tool_calls {
            for tc in tcs {
                out.push_str(&format!(
                    " [tool_call {} {}]",
                    tc.function.name, tc.function.arguments
                ));
            }
        }
        out.push('\n');
    }
    out
}

fn load_or_init_meta(meta_path: &Path, session_id: &str, config: &RunConfig) -> RunMeta {
    if let Ok(bytes) = std::fs::read(meta_path) {
        if let Ok(meta) = serde_json::from_slice::<RunMeta>(&bytes) {
            return meta;
        }
    }
    RunMeta {
        session_id: session_id.to_string(),
        model: config.model.clone(),
        api_mode: config.api_mode,
        turns: 0,
        total_input_tokens: 0,
        total_cached_tokens: 0,
        total_output_tokens: 0,
        total_cost_usd: 0.0,
        total_hf_cost_usd: None,
        cache_hit_rate: 0.0,
        elapsed_s: 0.0,
        status: "running".to_string(),
        stop_reason: None,
        trace_id: None,
    }
}

fn write_meta(path: &Path, meta: &RunMeta) -> Result<(), KernelError> {
    let bytes = serde_json::to_vec_pretty(meta)?;
    std::fs::write(path, bytes)?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn finish_run<E>(
    meta_path: &Path,
    result_path: &Path,
    meta: &mut RunMeta,
    started: Instant,
    status: &str,
    stop_reason: &str,
    final_response: &str,
    on_event: &Arc<E>,
    trace: &RunTrace,
) -> Result<RunOutput, KernelError>
where
    E: Fn(KernelEvent) + Send + Sync + 'static,
{
    meta.elapsed_s = started.elapsed().as_secs_f64();
    meta.status = status.to_string();
    meta.stop_reason = Some(stop_reason.to_string());
    write_meta(meta_path, meta)?;
    std::fs::write(result_path, final_response)?;

    // Surface telemetry export failures (e.g. an OTLP 403) as a structured
    // run warning instead of swallowing them. Flush first so a failed export
    // that is still queued in the batch processor is observed here.
    trace.telemetry().flush().await;
    let warnings = trace.telemetry().export_warnings();
    for warning in &warnings {
        eprintln!("boty-kernel warning: {warning}");
    }

    on_event(KernelEvent::Done {
        stop_reason: stop_reason.to_string(),
        turns: meta.turns,
        total_cost_usd: meta.total_cost_usd,
        cache_hit_rate: meta.cache_hit_rate,
        result_path: Some(result_path.display().to_string()),
        trace_id: meta.trace_id.clone(),
        warnings,
    });

    Ok(RunOutput {
        meta: meta.clone(),
        final_response: final_response.to_string(),
        result_path: result_path.to_path_buf(),
    })
}

async fn fail_run<E>(
    meta_path: &Path,
    meta: &mut RunMeta,
    started: Instant,
    err: LlmError,
    on_event: &Arc<E>,
    trace: &RunTrace,
) -> Result<RunOutput, KernelError>
where
    E: Fn(KernelEvent) + Send + Sync + 'static,
{
    meta.elapsed_s = started.elapsed().as_secs_f64();
    meta.status = "error".to_string();
    meta.stop_reason = Some("error".to_string());
    let _ = write_meta(meta_path, meta);
    on_event(KernelEvent::Error {
        message: err.to_string(),
    });
    trace.telemetry().flush().await;
    for warning in trace.telemetry().export_warnings() {
        eprintln!("boty-kernel warning: {warning}");
    }
    Err(KernelError::Llm(err))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn system_prompt_is_concise_and_preserves_runtime_contract() {
        let word_count = SYSTEM_PROMPT_TEMPLATE.split_whitespace().count();
        assert!(
            word_count < 200,
            "system prompt must stay under 200 words, got {word_count}"
        );
        let rendered = render_system_prompt(Path::new("/tmp/session/transcript.json"));
        assert!(rendered.contains("bash(command, timeout_s?)"));
        assert!(rendered.contains("nohup"));
        assert!(rendered.contains("log/outputs/"));
        assert!(rendered.contains("/tmp/session/transcript.json"));
        assert!(rendered.contains(".state/transcript.last_good.json"));
        assert!(rendered.contains("log/result.md"));
    }
}
