use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::sse::{Event as SseEvent, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use futures_util::StreamExt;
use serde_json::{json, Value};
use tempfile::TempDir;
use tokio_util::sync::CancellationToken;

use boty_kernel::config::{ApiMode, RunConfig};
use boty_kernel::events::KernelEvent;
use boty_kernel::kernel::{Kernel, RunMeta};
use boty_kernel::server::{build_router, CreateSessionResponse, ServerState};

type HandlerFn = Arc<dyn Fn(usize, Value) -> MockReply + Send + Sync>;

enum MockReply {
    SseChunks(Vec<String>),
    Error(StatusCode, String),
}

#[derive(Clone)]
struct MockServerState {
    call_count: Arc<AtomicUsize>,
    recorded_requests: Arc<Mutex<Vec<Value>>>,
    handler: HandlerFn,
}

async fn spawn_mock_llm(handler: HandlerFn) -> (String, Arc<Mutex<Vec<Value>>>) {
    let recorded = Arc::new(Mutex::new(Vec::new()));
    let state = MockServerState {
        call_count: Arc::new(AtomicUsize::new(0)),
        recorded_requests: Arc::clone(&recorded),
        handler,
    };

    let app = Router::new()
        .route("/v1/chat/completions", post(handle_mock_request))
        .route("/v1/responses", post(handle_mock_request))
        .with_state(state);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock server");
    let addr: SocketAddr = listener.local_addr().expect("mock local_addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    (format!("http://{addr}/v1"), recorded)
}

async fn handle_mock_request(
    State(state): State<MockServerState>,
    Json(body): Json<Value>,
) -> Response {
    let idx = state.call_count.fetch_add(1, Ordering::SeqCst);
    state.recorded_requests.lock().unwrap().push(body.clone());

    match (state.handler)(idx, body) {
        MockReply::Error(status, msg) => (status, msg).into_response(),
        MockReply::SseChunks(chunks) => {
            let stream =
                futures_util::stream::iter(chunks.into_iter().map(|c| {
                    Ok::<SseEvent, std::convert::Infallible>(SseEvent::default().data(c))
                }));
            Sse::new(stream).into_response()
        }
    }
}

fn chat_tool_call_chunks(
    call_id: &str,
    command: &str,
    timeout_s: Option<u64>,
    prompt_tokens: u64,
    cached_tokens: u64,
    completion_tokens: u64,
) -> Vec<String> {
    let args = match timeout_s {
        Some(t) => json!({ "command": command, "timeout_s": t }).to_string(),
        None => json!({ "command": command }).to_string(),
    };
    vec![
        json!({
            "id": "chatcmpl-tool",
            "object": "chat.completion.chunk",
            "choices": [{
                "index": 0,
                "delta": {
                    "role": "assistant",
                    "tool_calls": [{
                        "index": 0,
                        "id": call_id,
                        "type": "function",
                        "function": { "name": "bash", "arguments": args }
                    }]
                },
                "finish_reason": null
            }]
        })
        .to_string(),
        json!({
            "id": "chatcmpl-tool",
            "object": "chat.completion.chunk",
            "choices": [{ "index": 0, "delta": {}, "finish_reason": "tool_calls" }],
            "usage": {
                "prompt_tokens": prompt_tokens,
                "completion_tokens": completion_tokens,
                "prompt_tokens_details": { "cached_tokens": cached_tokens }
            }
        })
        .to_string(),
        "[DONE]".to_string(),
    ]
}

/// Like `chat_tool_call_chunks`, but the usage block carries a router-billed
/// `cost` (USD) so the kernel sees a billed cost far above the price table.
fn chat_tool_call_chunks_billed(
    call_id: &str,
    command: &str,
    prompt_tokens: u64,
    completion_tokens: u64,
    billed_cost_usd: f64,
) -> Vec<String> {
    let args = json!({ "command": command }).to_string();
    vec![
        json!({
            "id": "chatcmpl-tool",
            "object": "chat.completion.chunk",
            "choices": [{
                "index": 0,
                "delta": {
                    "role": "assistant",
                    "tool_calls": [{
                        "index": 0,
                        "id": call_id,
                        "type": "function",
                        "function": { "name": "bash", "arguments": args }
                    }]
                },
                "finish_reason": null
            }]
        })
        .to_string(),
        json!({
            "id": "chatcmpl-tool",
            "object": "chat.completion.chunk",
            "choices": [{ "index": 0, "delta": {}, "finish_reason": "tool_calls" }],
            "usage": {
                "prompt_tokens": prompt_tokens,
                "completion_tokens": completion_tokens,
                "prompt_tokens_details": { "cached_tokens": 0 },
                "cost": billed_cost_usd
            }
        })
        .to_string(),
        "[DONE]".to_string(),
    ]
}

fn chat_text_chunks(
    tokens: &[&str],
    prompt_tokens: u64,
    cached_tokens: u64,
    completion_tokens: u64,
) -> Vec<String> {
    let mut chunks: Vec<String> = tokens
        .iter()
        .map(|t| {
            json!({
                "id": "chatcmpl-final",
                "object": "chat.completion.chunk",
                "choices": [{
                    "index": 0,
                    "delta": { "content": t },
                    "finish_reason": null
                }]
            })
            .to_string()
        })
        .collect();
    chunks.push(
        json!({
            "id": "chatcmpl-final",
            "object": "chat.completion.chunk",
            "choices": [{ "index": 0, "delta": {}, "finish_reason": "stop" }],
            "usage": {
                "prompt_tokens": prompt_tokens,
                "completion_tokens": completion_tokens,
                "prompt_tokens_details": { "cached_tokens": cached_tokens }
            }
        })
        .to_string(),
    );
    chunks.push("[DONE]".to_string());
    chunks
}

/// 1. Multi-turn bash tool execution + `:provider` suffix preservation + output truncation.
#[tokio::test]
async fn test_multiturn_bash_execution_and_truncation() {
    let (base_url, recorded) = spawn_mock_llm(Arc::new(|call_idx, _req| match call_idx {
        0 => MockReply::SseChunks(chat_tool_call_chunks(
            "call_1",
            "printf 'A%.0s' {1..500}; echo DONE_MARKER",
            Some(30),
            1000,
            200,
            50,
        )),
        1 => MockReply::SseChunks(chat_tool_call_chunks(
            "call_2",
            "echo hello-from-turn-2",
            None,
            1500,
            500,
            40,
        )),
        _ => MockReply::SseChunks(chat_text_chunks(&["All ", "done!"], 1800, 800, 20)),
    }))
    .await;

    let tmp = TempDir::new().unwrap();
    let session_dir = tmp.path().join("session");
    let workdir = tmp.path().join("work");
    std::fs::create_dir_all(&workdir).unwrap();

    let config = RunConfig {
        base_url,
        model: "Qwen/Qwen4-35B-A3B:primeintellect".to_string(),
        api_key: Some("test-key".to_string()),
        max_output_bytes: 120,
        context_window: Some(128_000),
        ..RunConfig::default()
    };

    let events: Arc<Mutex<Vec<KernelEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let events_cb = Arc::clone(&events);

    let kernel = Kernel::new();
    let out = kernel
        .run_task(
            "sess-multiturn",
            &session_dir,
            &workdir,
            &config,
            "Run two commands and summarize.",
            CancellationToken::new(),
            move |ev| {
                events_cb.lock().unwrap().push(ev);
            },
        )
        .await
        .expect("kernel run should succeed");

    assert_eq!(out.meta.turns, 3);
    assert_eq!(out.meta.status, "completed");
    assert_eq!(out.meta.stop_reason.as_deref(), Some("completed"));
    assert_eq!(out.final_response, "All done!");
    assert_eq!(out.meta.total_input_tokens, 4300);
    assert_eq!(out.meta.total_cached_tokens, 1500);
    assert_eq!(out.meta.total_output_tokens, 110);
    assert!(out.meta.total_cost_usd > 0.0);

    // Verify `:provider` suffix was NOT stripped in requests.
    let reqs = recorded.lock().unwrap();
    assert_eq!(reqs.len(), 3);
    assert_eq!(
        reqs[0]["model"].as_str(),
        Some("Qwen/Qwen4-35B-A3B:primeintellect")
    );

    // Verify turn 1 output was truncated and saved under `<session>/log/outputs/`.
    let tool_msg = reqs[1]["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["role"] == "tool")
        .expect("tool message in turn 2 request");
    let tool_content = tool_msg["content"].as_str().unwrap();
    assert!(tool_content.contains("truncated"));
    assert!(tool_content.contains("log/outputs/"));
    assert!(tool_content.contains("[meter] turn=1 ctx=1000/128000"));

    // Verify `log/result.md` and `.state/meta.json` persisted.
    let result_md = std::fs::read_to_string(session_dir.join("log/result.md")).unwrap();
    assert_eq!(result_md, "All done!");
    let meta: RunMeta =
        serde_json::from_slice(&std::fs::read(session_dir.join(".state/meta.json")).unwrap())
            .unwrap();
    assert_eq!(meta.turns, 3);
    assert_eq!(meta.status, "completed");

    let evs = events.lock().unwrap();
    assert!(evs.iter().any(|e| matches!(
        e,
        KernelEvent::ToolEnd {
            truncated: true,
            ..
        }
    )));
    assert!(evs.iter().any(|e| matches!(e, KernelEvent::Done { .. })));
}

/// 1b. Responses API (`/responses`) streaming compatibility.
#[tokio::test]
async fn test_responses_api_streaming() {
    let (base_url, recorded) = spawn_mock_llm(Arc::new(|call_idx, _req| match call_idx {
        0 => MockReply::SseChunks(vec![
            json!({
                "type": "response.output_item.added",
                "item": {
                    "id": "fc_1",
                    "type": "function_call",
                    "call_id": "call_resp_1",
                    "name": "bash",
                    "arguments": ""
                }
            })
            .to_string(),
            json!({
                "type": "response.function_call_arguments.delta",
                "item_id": "fc_1",
                "delta": "{\"command\":\"echo from-responses\"}"
            })
            .to_string(),
            json!({
                "type": "response.completed",
                "response": {
                    "usage": {
                        "input_tokens": 500,
                        "output_tokens": 25,
                        "input_tokens_details": { "cached_tokens": 100 }
                    }
                }
            })
            .to_string(),
        ]),
        _ => MockReply::SseChunks(vec![
            json!({ "type": "response.output_text.delta", "delta": "Responses " }).to_string(),
            json!({ "type": "response.output_text.delta", "delta": "OK" }).to_string(),
            json!({
                "type": "response.completed",
                "response": {
                    "usage": {
                        "input_tokens": 700,
                        "output_tokens": 10,
                        "input_tokens_details": { "cached_tokens": 300 }
                    }
                }
            })
            .to_string(),
        ]),
    }))
    .await;

    let tmp = TempDir::new().unwrap();
    let session_dir = tmp.path().join("session");
    let workdir = tmp.path().join("work");
    std::fs::create_dir_all(&workdir).unwrap();

    let config = RunConfig {
        base_url,
        model: "deepseek-ai/DeepSeek-V4.1-Flash-1017:cohere".to_string(),
        api_mode: ApiMode::Responses,
        ..RunConfig::default()
    };

    let kernel = Kernel::new();
    let out = kernel
        .run_task(
            "sess-responses",
            &session_dir,
            &workdir,
            &config,
            "Test responses API",
            CancellationToken::new(),
            |_| {},
        )
        .await
        .expect("responses api run should succeed");

    assert_eq!(out.final_response, "Responses OK");
    assert_eq!(out.meta.total_cached_tokens, 400);
    let reqs = recorded.lock().unwrap();
    assert_eq!(
        reqs[0]["model"].as_str(),
        Some("deepseek-ai/DeepSeek-V4.1-Flash-1017:cohere")
    );
}

/// 2. Timeout kill (`setsid` + `killpg` killing child process tree).
#[tokio::test]
async fn test_timeout_kills_entire_process_group() {
    let tmp = TempDir::new().unwrap();
    let session_dir = tmp.path().join("session");
    let workdir = tmp.path().join("work");
    std::fs::create_dir_all(&workdir).unwrap();
    let pid_file = workdir.join("grandchild.pid");
    let cmd = format!("sleep 60 & echo $! > {}; sleep 60", pid_file.display());

    let (base_url, _recorded) = spawn_mock_llm(Arc::new(move |call_idx, _req| match call_idx {
        0 => MockReply::SseChunks(chat_tool_call_chunks(
            "call_timeout",
            &cmd,
            Some(1),
            200,
            0,
            20,
        )),
        _ => MockReply::SseChunks(chat_text_chunks(&["Timed out handled."], 300, 0, 10)),
    }))
    .await;

    let config = RunConfig {
        base_url,
        ..RunConfig::default()
    };

    let events: Arc<Mutex<Vec<KernelEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let events_cb = Arc::clone(&events);

    let started = Instant::now();
    let kernel = Kernel::new();
    let out = kernel
        .run_task(
            "sess-timeout",
            &session_dir,
            &workdir,
            &config,
            "Run a slow tree",
            CancellationToken::new(),
            move |ev| events_cb.lock().unwrap().push(ev),
        )
        .await
        .expect("run should complete after timeout");

    assert!(
        started.elapsed() < Duration::from_secs(6),
        "timeout kill should return promptly, took {:?}",
        started.elapsed()
    );
    assert_eq!(out.final_response, "Timed out handled.");

    {
        let evs = events.lock().unwrap();
        assert!(evs.iter().any(|e| matches!(
            e,
            KernelEvent::ToolEnd {
                timed_out: true,
                ..
            }
        )));
    }

    // Verify grandchild `sleep 60` process was killed by `killpg`.
    let pid_str = std::fs::read_to_string(&pid_file).expect("grandchild pid file written");
    let grandchild_pid: i32 = pid_str.trim().parse().expect("valid pid");

    // Allow brief kernel cleanup.
    tokio::time::sleep(Duration::from_millis(100)).await;
    #[cfg(unix)]
    {
        let alive = unsafe { libc::kill(grandchild_pid, 0) };
        assert_eq!(
            alive, -1,
            "grandchild pid {grandchild_pid} should be dead after killpg"
        );
    }
}

/// 3. Detached job (`nohup ... &`) returning promptly without hanging.
#[tokio::test]
async fn test_detached_background_job_returns_promptly() {
    let tmp = TempDir::new().unwrap();
    let session_dir = tmp.path().join("session");
    let workdir = tmp.path().join("work");
    std::fs::create_dir_all(&workdir).unwrap();
    let bg_pid_file = workdir.join("bg.pid");
    let bg_log_file = workdir.join("bg.log");
    let cmd = format!(
        "nohup sleep 30 > {} 2>&1 < /dev/null & echo $! > {}; echo detached-ok",
        bg_log_file.display(),
        bg_pid_file.display()
    );

    let (base_url, _recorded) = spawn_mock_llm(Arc::new(move |call_idx, _req| match call_idx {
        0 => MockReply::SseChunks(chat_tool_call_chunks("call_bg", &cmd, Some(20), 200, 0, 20)),
        _ => MockReply::SseChunks(chat_text_chunks(&["Detached launched."], 300, 0, 10)),
    }))
    .await;

    let config = RunConfig {
        base_url,
        ..RunConfig::default()
    };

    let started = Instant::now();
    let kernel = Kernel::new();
    let out = kernel
        .run_task(
            "sess-detached",
            &session_dir,
            &workdir,
            &config,
            "Launch detached job",
            CancellationToken::new(),
            |_| {},
        )
        .await
        .expect("detached job run should succeed");

    assert!(
        started.elapsed() < Duration::from_secs(4),
        "detached job should not hang waiting on background sleep; elapsed {:?}",
        started.elapsed()
    );
    assert_eq!(out.final_response, "Detached launched.");

    // Verify background process survived and clean it up.
    let pid_str = std::fs::read_to_string(&bg_pid_file).expect("bg pid written");
    let bg_pid: i32 = pid_str.trim().parse().expect("valid bg pid");
    #[cfg(unix)]
    {
        let alive = unsafe { libc::kill(bg_pid, 0) };
        assert_eq!(alive, 0, "detached background job should still be running");
        unsafe {
            libc::kill(bg_pid, libc::SIGKILL);
        }
    }
}

/// 4. `transcript.json` edit adoption + automatic rollback to `transcript.last_good.json` on provider rejection.
#[tokio::test]
async fn test_transcript_edit_adoption_and_rollback_on_provider_rejection() {
    let tmp = TempDir::new().unwrap();
    let session_dir = tmp.path().join("session");
    let workdir = tmp.path().join("work");
    std::fs::create_dir_all(&workdir).unwrap();
    let transcript_path = session_dir.join("transcript.json");

    // Turn 1: model edits transcript.json to a valid JSON array that triggers a 400 from the provider.
    // Turn 2 (attempt 1): provider rejects with 400 -> kernel rolls back to last_good.json and retries.
    // Turn 2 (attempt 2): provider sees reverted transcript + kernel recovery notice, then runs a valid edit.
    // Turn 3: provider accepts the valid edited transcript and finishes!
    let edit_bad_seq_cmd = format!(
        r#"cat <<'EOF' > {}
[
  {{"role": "system", "content": "pruned"}},
  {{"role": "user", "content": "BAD_SEQUENCE_TRIGGER"}}
]
EOF"#,
        transcript_path.display()
    );
    let edit_good_cmd = format!(
        r#"cat <<'EOF' > {}
[
  {{"role": "system", "content": "pruned"}},
  {{"role": "user", "content": "GOOD_PRUNED_CONTEXT"}}
]
EOF"#,
        transcript_path.display()
    );

    let (base_url, recorded) = spawn_mock_llm(Arc::new(move |call_idx, req| {
        let msgs = req["messages"].as_array().cloned().unwrap_or_default();
        let has_bad_trigger = msgs.iter().any(|m| {
            m["content"]
                .as_str()
                .map(|c| c.contains("BAD_SEQUENCE_TRIGGER"))
                .unwrap_or(false)
        });
        let has_good_pruned = msgs.iter().any(|m| {
            m["content"]
                .as_str()
                .map(|c| c.contains("GOOD_PRUNED_CONTEXT"))
                .unwrap_or(false)
        });

        if has_bad_trigger {
            return MockReply::Error(
                StatusCode::BAD_REQUEST,
                r#"{"error":"invalid message sequence"}"#.to_string(),
            );
        }
        if has_good_pruned {
            return MockReply::SseChunks(chat_text_chunks(&["Pruned and recovered!"], 400, 0, 15));
        }

        match call_idx {
            0 => MockReply::SseChunks(chat_tool_call_chunks(
                "call_edit_bad",
                &edit_bad_seq_cmd,
                Some(10),
                300,
                0,
                30,
            )),
            _ => MockReply::SseChunks(chat_tool_call_chunks(
                "call_edit_good",
                &edit_good_cmd,
                Some(10),
                400,
                0,
                30,
            )),
        }
    }))
    .await;

    let config = RunConfig {
        base_url,
        ..RunConfig::default()
    };

    let events: Arc<Mutex<Vec<KernelEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let events_cb = Arc::clone(&events);

    let kernel = Kernel::new();
    let out = kernel
        .run_task(
            "sess-transcript",
            &session_dir,
            &workdir,
            &config,
            "Prune context safely",
            CancellationToken::new(),
            move |ev| events_cb.lock().unwrap().push(ev),
        )
        .await
        .expect("run should recover from rollback and adopt valid edit");

    assert_eq!(out.final_response, "Pruned and recovered!");

    let evs = events.lock().unwrap();
    let adopted_count = evs
        .iter()
        .filter(|e| {
            matches!(
                e,
                KernelEvent::TranscriptEdited {
                    reverted: false,
                    ..
                }
            )
        })
        .count();
    let reverted_count = evs
        .iter()
        .filter(|e| matches!(e, KernelEvent::TranscriptEdited { reverted: true, .. }))
        .count();
    assert!(
        adopted_count >= 2,
        "expected >=2 transcript edit adoptions, got {adopted_count}"
    );
    assert_eq!(
        reverted_count, 1,
        "expected 1 automatic rollback on 400 rejection"
    );

    // Verify retry request after 400 contained the kernel recovery notice.
    let reqs = recorded.lock().unwrap();
    let retry_msgs = reqs[2]["messages"].as_array().unwrap();
    assert!(retry_msgs.iter().any(|m| {
        m["content"]
            .as_str()
            .map(|c| c.contains("Reverted to .state/transcript.last_good.json"))
            .unwrap_or(false)
    }));
}

/// 5. `max_cost_usd` hard-limit stop.
#[tokio::test]
async fn test_max_cost_usd_hard_limit() {
    let (base_url, recorded) = spawn_mock_llm(Arc::new(|_call_idx, _req| {
        // 1_000_000 input tokens on Qwen4-35B ($0.06/M) + 100_000 output ($0.36/M) = $0.096 > $0.05 cap.
        MockReply::SseChunks(chat_tool_call_chunks(
            "call_expensive",
            "echo expensive-turn",
            Some(10),
            1_000_000,
            0,
            100_000,
        ))
    }))
    .await;

    let tmp = TempDir::new().unwrap();
    let session_dir = tmp.path().join("session");
    let workdir = tmp.path().join("work");
    std::fs::create_dir_all(&workdir).unwrap();

    let config = RunConfig {
        base_url,
        model: "Qwen/Qwen4-35B-A3B:primeintellect".to_string(),
        max_cost_usd: Some(0.05),
        max_turns: 10,
        ..RunConfig::default()
    };

    let events: Arc<Mutex<Vec<KernelEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let events_cb = Arc::clone(&events);

    let kernel = Kernel::new();
    let out = kernel
        .run_task(
            "sess-cost-cap",
            &session_dir,
            &workdir,
            &config,
            "Do expensive work",
            CancellationToken::new(),
            move |ev| events_cb.lock().unwrap().push(ev),
        )
        .await
        .expect("cost limit stop should return Ok with stopped meta");

    assert_eq!(out.meta.turns, 1);
    assert_eq!(out.meta.status, "stopped");
    assert_eq!(out.meta.stop_reason.as_deref(), Some("max_cost_usd"));
    assert!(out.meta.total_cost_usd >= 0.05);
    assert_eq!(
        recorded.lock().unwrap().len(),
        1,
        "must not make another LLM call after exceeding max_cost_usd"
    );

    let meta: RunMeta =
        serde_json::from_slice(&std::fs::read(session_dir.join(".state/meta.json")).unwrap())
            .unwrap();
    assert_eq!(meta.stop_reason.as_deref(), Some("max_cost_usd"));

    let evs = events.lock().unwrap();
    assert!(evs.iter().any(|e| matches!(
        e,
        KernelEvent::Done { stop_reason, .. } if stop_reason == "max_cost_usd"
    )));
}

/// 5a2. The cap counts each call at max(billed, computed): a model that bills
/// $0.20 per call under a $0.25 cap must stop after the FIRST call.
#[tokio::test]
async fn test_cap_counts_router_billed_cost() {
    let (base_url, recorded) = spawn_mock_llm(Arc::new(|_call_idx, _req| {
        MockReply::SseChunks(chat_tool_call_chunks_billed(
            "call_billed",
            "echo billed-turn",
            1_000,
            100,
            0.20,
        ))
    }))
    .await;

    let tmp = TempDir::new().unwrap();
    let session_dir = tmp.path().join("session");
    let workdir = tmp.path().join("work");
    std::fs::create_dir_all(&workdir).unwrap();

    let config = RunConfig {
        base_url,
        model: "Qwen/Qwen4-35B-A3B:primeintellect".to_string(),
        max_cost_usd: Some(0.25),
        max_turns: 10,
        ..RunConfig::default()
    };

    let out = Kernel::new()
        .run_task(
            "sess-billed-cap",
            &session_dir,
            &workdir,
            &config,
            "Do billed work",
            CancellationToken::new(),
            |_| {},
        )
        .await
        .expect("billed cost cap stop should return Ok with stopped meta");

    assert_eq!(
        recorded.lock().unwrap().len(),
        1,
        "a $0.20 billed call under a $0.25 cap must stop after the first call"
    );
    assert_eq!(out.meta.turns, 1);
    assert_eq!(out.meta.status, "stopped");
    assert_eq!(out.meta.stop_reason.as_deref(), Some("max_cost_usd"));
    assert!(
        out.meta.total_cost_usd >= 0.20,
        "the running total must count the billed cost, got {}",
        out.meta.total_cost_usd
    );
}

/// 5b. Worst-case check BEFORE the call: prompt tokens * input price +
/// max_tokens (default 32_000) * output price must fit under max_cost_usd.
#[tokio::test]
async fn test_worst_case_check_refuses_call_before_it_happens() {
    let (base_url, recorded) = spawn_mock_llm(Arc::new(|_call_idx, _req| {
        MockReply::SseChunks(chat_text_chunks(&["should never be called"], 10, 0, 5))
    }))
    .await;

    let tmp = TempDir::new().unwrap();
    let session_dir = tmp.path().join("session");
    let workdir = tmp.path().join("work");
    std::fs::create_dir_all(&workdir).unwrap();

    // Qwen output price is $0.36/M, so 32_000 default max_tokens alone is
    // $0.01152 worst case: a $0.001 cap must refuse the call up front.
    let config = RunConfig {
        base_url,
        model: "Qwen/Qwen4-35B-A3B:primeintellect".to_string(),
        max_cost_usd: Some(0.001),
        max_turns: 5,
        ..RunConfig::default()
    };

    let out = Kernel::new()
        .run_task(
            "sess-worst-case",
            &session_dir,
            &workdir,
            &config,
            "Do work",
            CancellationToken::new(),
            |_| {},
        )
        .await
        .expect("worst-case refusal should return Ok with stopped meta");

    assert_eq!(out.meta.turns, 0);
    assert_eq!(out.meta.status, "stopped");
    assert_eq!(out.meta.stop_reason.as_deref(), Some("max_cost_usd"));
    assert_eq!(
        recorded.lock().unwrap().len(),
        0,
        "the refused call must never reach the provider"
    );
}

/// 5b2. An unpriced model has no worst case, so a cost cap cannot be
/// enforced: the call is refused instead of being sent blind.
#[tokio::test]
async fn test_unpriced_model_is_refused_when_max_cost_usd_is_set() {
    let (base_url, recorded) = spawn_mock_llm(Arc::new(|_call_idx, _req| {
        MockReply::SseChunks(chat_text_chunks(&["should never be called"], 10, 0, 5))
    }))
    .await;

    let tmp = TempDir::new().unwrap();
    let session_dir = tmp.path().join("session");
    let workdir = tmp.path().join("work");
    std::fs::create_dir_all(&workdir).unwrap();

    let config = RunConfig {
        base_url,
        model: "some-org/Unpriced-Model-9000".to_string(),
        max_cost_usd: Some(1.0),
        max_turns: 5,
        ..RunConfig::default()
    };

    let out = Kernel::new()
        .run_task(
            "sess-unpriced",
            &session_dir,
            &workdir,
            &config,
            "Do work",
            CancellationToken::new(),
            |_| {},
        )
        .await
        .expect("unpriced refusal should return Ok with stopped meta");

    assert_eq!(out.meta.turns, 0);
    assert_eq!(out.meta.status, "stopped");
    assert_eq!(out.meta.stop_reason.as_deref(), Some("max_cost_usd"));
    assert_eq!(
        recorded.lock().unwrap().len(),
        0,
        "an unpriced model must never be called when max_cost_usd is set"
    );
}

/// 5c. max_tokens defaults to 32_000 in the request payload and in the
/// worst-case calculation; an explicit max_tokens is honored.
#[tokio::test]
async fn test_max_tokens_defaults_to_32000() {
    let (base_url, recorded) = spawn_mock_llm(Arc::new(|_call_idx, _req| {
        MockReply::SseChunks(chat_text_chunks(&["done"], 100, 0, 5))
    }))
    .await;

    let tmp = TempDir::new().unwrap();
    let session_dir = tmp.path().join("session");
    let workdir = tmp.path().join("work");
    std::fs::create_dir_all(&workdir).unwrap();

    let config = RunConfig {
        base_url,
        model: "Qwen/Qwen4-35B-A3B:primeintellect".to_string(),
        max_cost_usd: Some(1.0),
        max_turns: 2,
        ..RunConfig::default()
    };
    assert_eq!(config.resolved_max_tokens(), 32_000);

    Kernel::new()
        .run_task(
            "sess-max-tokens",
            &session_dir,
            &workdir,
            &config,
            "Do work",
            CancellationToken::new(),
            |_| {},
        )
        .await
        .expect("run should succeed");

    let reqs = recorded.lock().unwrap();
    assert_eq!(reqs[0]["max_tokens"].as_u64(), Some(32_000));
}

/// 6. Concurrent SSE streaming + WebSocket + ticket auth enforcement + cancel.
#[tokio::test]
async fn test_serve_concurrent_sse_ws_ticket_auth_and_cancel() {
    let (mock_llm_url, _recorded) = spawn_mock_llm(Arc::new(|call_idx, _req| match call_idx {
        0 => MockReply::SseChunks(chat_tool_call_chunks(
            "call_long",
            "sleep 30",
            Some(60),
            100,
            0,
            10,
        )),
        _ => MockReply::SseChunks(chat_text_chunks(&["Should not reach"], 100, 0, 10)),
    }))
    .await;

    let tmp = TempDir::new().unwrap();
    let sessions_root = tmp.path().join("sessions");
    let workdir = tmp.path().join("work");
    std::fs::create_dir_all(&workdir).unwrap();

    let state = ServerState::new(sessions_root, 300);
    let app = build_router(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let base = format!("http://{addr}");
    let http = reqwest::Client::new();

    // Create session 1
    let s1: CreateSessionResponse = http
        .post(format!("{base}/api/sessions"))
        .json(&json!({
            "workdir": workdir,
            "config": {
                "base_url": mock_llm_url,
                "model": "Qwen/Qwen4-35B-A3B:primeintellect"
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    // Create session 2 (for cross-session ticket rejection check)
    let s2: CreateSessionResponse = http
        .post(format!("{base}/api/sessions"))
        .json(&json!({ "workdir": workdir }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    // 1. Missing ticket -> 401
    let res = http
        .get(format!("{base}/api/sessions/{}/stream", s1.session_id))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), reqwest::StatusCode::UNAUTHORIZED);

    // 2. Invalid ticket -> 401
    let res = http
        .get(format!(
            "{base}/api/sessions/{}/stream?ticket=bogus",
            s1.session_id
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), reqwest::StatusCode::UNAUTHORIZED);

    // 3. Wrong-session ticket -> 403
    let res = http
        .get(format!(
            "{base}/api/sessions/{}/stream?ticket={}",
            s1.session_id, s2.ticket
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), reqwest::StatusCode::FORBIDDEN);

    // 4. Expired ticket -> 401
    let (expired_ticket, _) = state.mint_ticket_with_ttl_ms(&s1.session_id, -5_000).await;
    let res = http
        .get(format!(
            "{base}/api/sessions/{}/stream?ticket={expired_ticket}",
            s1.session_id
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), reqwest::StatusCode::UNAUTHORIZED);

    // Open TWO concurrent SSE clients + ONE WebSocket client on session 1
    let sse_url = format!(
        "{base}/api/sessions/{}/stream?ticket={}",
        s1.session_id, s1.ticket
    );
    let sse_resp_1 = http.get(&sse_url).send().await.unwrap();
    assert_eq!(sse_resp_1.status(), reqwest::StatusCode::OK);
    let sse_resp_2 = http.get(&sse_url).send().await.unwrap();
    assert_eq!(sse_resp_2.status(), reqwest::StatusCode::OK);

    let ws_url = format!(
        "ws://{addr}/api/sessions/{}/stream?ticket={}",
        s1.session_id, s1.ticket
    );
    let (mut ws_stream, _ws_resp) = tokio_tungstenite::connect_async(&ws_url)
        .await
        .expect("websocket connect");

    let sse_task_1 = tokio::spawn(collect_sse_until_done(sse_resp_1));
    let sse_task_2 = tokio::spawn(collect_sse_until_done(sse_resp_2));
    let ws_task = tokio::spawn(async move {
        let mut events = Vec::new();
        while let Some(Ok(msg)) = ws_stream.next().await {
            if let tokio_tungstenite::tungstenite::Message::Text(text) = msg {
                if let Ok(ev) = serde_json::from_str::<KernelEvent>(&text) {
                    let is_done = matches!(ev, KernelEvent::Done { .. });
                    events.push(ev);
                    if is_done {
                        break;
                    }
                }
            }
        }
        events
    });

    // Submit message to start the long-running bash tool
    let submit_res = http
        .post(format!("{base}/api/sessions/{}/messages", s1.session_id))
        .json(&json!({ "content": "Run a long sleep" }))
        .send()
        .await
        .unwrap();
    assert_eq!(submit_res.status(), reqwest::StatusCode::ACCEPTED);

    // Wait briefly for `sleep 30` to start, then cancel!
    tokio::time::sleep(Duration::from_millis(300)).await;
    let cancel_started = Instant::now();
    let cancel_res = http
        .post(format!("{base}/api/sessions/{}/cancel", s1.session_id))
        .send()
        .await
        .unwrap();
    assert_eq!(cancel_res.status(), reqwest::StatusCode::OK);

    let (evs1, evs2, ws_evs) = tokio::time::timeout(Duration::from_secs(6), async {
        let e1 = sse_task_1.await.unwrap();
        let e2 = sse_task_2.await.unwrap();
        let w = ws_task.await.unwrap();
        (e1, e2, w)
    })
    .await
    .expect("cancel should finish all streams promptly");

    assert!(
        cancel_started.elapsed() < Duration::from_secs(5),
        "cancel took too long: {:?}",
        cancel_started.elapsed()
    );

    for (label, list) in [("sse1", &evs1), ("sse2", &evs2), ("ws", &ws_evs)] {
        assert!(
            list.iter()
                .any(|e| matches!(e, KernelEvent::ToolStart { .. })),
            "{label} missing tool_start"
        );
        assert!(
            list.iter().any(
                |e| matches!(e, KernelEvent::Done { stop_reason, .. } if stop_reason == "cancelled")
            ),
            "{label} missing cancelled done event: {list:?}"
        );
    }
}

async fn collect_sse_until_done(resp: reqwest::Response) -> Vec<KernelEvent> {
    let mut events = Vec::new();
    let mut buf = String::new();
    let mut stream = resp.bytes_stream();
    while let Some(Ok(chunk)) = stream.next().await {
        buf.push_str(&String::from_utf8_lossy(&chunk));
        while let Some(pos) = buf.find('\n') {
            let line = buf[..pos].trim_end_matches('\r').to_string();
            buf.drain(..=pos);
            if let Some(data) = line.strip_prefix("data:") {
                let data = data.trim();
                if let Ok(ev) = serde_json::from_str::<KernelEvent>(data) {
                    let is_done = matches!(ev, KernelEvent::Done { .. });
                    events.push(ev);
                    if is_done {
                        return events;
                    }
                }
            }
        }
    }
    events
}

#[tokio::test]
async fn server_healthz_returns_200_ok() {
    let dir = TempDir::new().unwrap();
    let state = ServerState::new(dir.path().to_path_buf(), 60);
    let app = build_router(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let resp = reqwest::get(format!("http://{addr}/healthz"))
        .await
        .expect("GET /healthz");
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(resp.text().await.unwrap(), "ok");
}

#[test]
fn resolve_bind_addr_honors_flag_port_env_and_default() {
    use boty_kernel::server::resolve_bind_addr;

    let explicit: SocketAddr = "127.0.0.1:9999".parse().unwrap();
    assert_eq!(
        resolve_bind_addr(Some(explicit), Some("8080")).unwrap(),
        explicit
    );
    assert_eq!(
        resolve_bind_addr(None, Some("9090")).unwrap(),
        "0.0.0.0:9090".parse::<SocketAddr>().unwrap()
    );
    assert_eq!(
        resolve_bind_addr(None, Some("")).unwrap(),
        "127.0.0.1:8080".parse::<SocketAddr>().unwrap()
    );
    assert_eq!(
        resolve_bind_addr(None, None).unwrap(),
        "127.0.0.1:8080".parse::<SocketAddr>().unwrap()
    );
    assert!(resolve_bind_addr(None, Some("not-a-port")).is_err());
}
