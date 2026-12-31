//! OpenTelemetry tracing tests: redaction, trimming, span hierarchy, fail-safe export.

use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::response::sse::{Event as SseEvent, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use opentelemetry_sdk::export::trace::{ExportResult, SpanData, SpanExporter};
use opentelemetry_sdk::testing::trace::InMemorySpanExporter;
use opentelemetry_sdk::trace::{Sampler, TracerProvider};
use opentelemetry_sdk::Resource;
use serde_json::{json, Value};
use tempfile::TempDir;
use tokio_util::sync::CancellationToken;

use boty_kernel::config::RunConfig;
use boty_kernel::kernel::Kernel;
use boty_kernel::telemetry::{
    redact_secrets, trim_head_bytes, trim_tail_bytes, RunTrace, Telemetry, MAX_PROMPT_BYTES,
    MAX_TOOL_TAIL_BYTES,
};

// ---------------------------------------------------------------------------
// Test exporter: InMemorySpanExporter whose shutdown does not wipe the spans.
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct SharedInMemoryExporter {
    inner: InMemorySpanExporter,
}

impl SpanExporter for SharedInMemoryExporter {
    fn export(
        &mut self,
        batch: Vec<SpanData>,
    ) -> futures_util::future::BoxFuture<'static, ExportResult> {
        self.inner.export(batch)
    }

    fn shutdown(&mut self) {
        // Keep collected spans readable after the provider shuts down.
    }

    fn set_resource(&mut self, resource: &Resource) {
        self.inner.set_resource(resource);
    }
}

fn test_provider() -> (TracerProvider, InMemorySpanExporter) {
    let exporter = InMemorySpanExporter::default();
    let provider = TracerProvider::builder()
        .with_sampler(Sampler::AlwaysOn)
        .with_resource(Resource::new(vec![opentelemetry::KeyValue::new(
            "service.name",
            "boty-kernel",
        )]))
        .with_simple_exporter(SharedInMemoryExporter {
            inner: exporter.clone(),
        })
        .build();
    (provider, exporter)
}

fn attr<'a>(span: &'a SpanData, key: &str) -> Option<&'a opentelemetry::Value> {
    span.attributes
        .iter()
        .find(|kv| kv.key.as_str() == key)
        .map(|kv| &kv.value)
}

fn attr_str(span: &SpanData, key: &str) -> Option<String> {
    attr(span, key).map(|v| v.to_string())
}

// ---------------------------------------------------------------------------
// Mock LLM server
// ---------------------------------------------------------------------------

async fn spawn_mock_llm(chunks: Vec<Vec<String>>) -> String {
    let state = Arc::new(Mutex::new((0usize, chunks)));
    let app = Router::new()
        .route(
            "/v1/chat/completions",
            post(move |Json(_body): Json<Value>| {
                let state = Arc::clone(&state);
                async move {
                    let payload = {
                        let mut guard = state.lock().unwrap();
                        let idx = guard.0;
                        guard.0 += 1;
                        guard.1.get(idx).cloned().unwrap_or_default()
                    };
                    let stream = futures_util::stream::iter(payload.into_iter().map(|c| {
                        Ok::<SseEvent, std::convert::Infallible>(SseEvent::default().data(c))
                    }));
                    Sse::new(stream).into_response() as Response
                }
            }),
        )
        .with_state(());

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock llm");
    let addr: SocketAddr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://{addr}/v1")
}

fn tool_call_chunks(call_id: &str, command: &str) -> Vec<String> {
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
                "prompt_tokens": 1000,
                "completion_tokens": 50,
                "prompt_tokens_details": { "cached_tokens": 200 }
            }
        })
        .to_string(),
        "[DONE]".to_string(),
    ]
}

fn text_chunks(text: &str) -> Vec<String> {
    vec![
        json!({
            "id": "chatcmpl-final",
            "object": "chat.completion.chunk",
            "choices": [{
                "index": 0,
                "delta": { "content": text },
                "finish_reason": null
            }]
        })
        .to_string(),
        json!({
            "id": "chatcmpl-final",
            "object": "chat.completion.chunk",
            "choices": [{ "index": 0, "delta": {}, "finish_reason": "stop" }],
            "usage": {
                "prompt_tokens": 1200,
                "completion_tokens": 30,
                "prompt_tokens_details": { "cached_tokens": 400 }
            }
        })
        .to_string(),
        "[DONE]".to_string(),
    ]
}

fn run_config(base_url: String) -> RunConfig {
    RunConfig {
        base_url,
        model: "Qwen/Qwen4-35B-A3B:primeintellect".to_string(),
        api_key: Some("test-key".to_string()),
        ..RunConfig::default()
    }
}

// ---------------------------------------------------------------------------
// 1. Redaction
// ---------------------------------------------------------------------------

const FAKE_SECRETS: &[&str] = &[
    "ghp_FakeToken123456",
    "hf_FakeHfSecret987",
    "sk-FakeOpenAiKey456",
    "FakeJwtTokenXYZ",
    "FakeApiKey999",
];

#[test]
fn redact_secrets_covers_all_required_patterns() {
    let input = "ghp_FakeToken123456 hf_FakeHfSecret987 sk-FakeOpenAiKey456 \
                 Bearer FakeJwtTokenXYZ api_key=FakeApiKey999 token=abc123 \
                 secret=s3cr3t password=hunter2 github_pat_FakePat111 gho_FakeOauth222 \
                 {\"token\": \"json-token-value\", \"api_key\": \"json-api-key\"}";
    let out = redact_secrets(input);
    for secret in FAKE_SECRETS {
        assert!(!out.contains(secret), "secret leaked: {secret} in {out}");
    }
    for leaked in [
        "abc123",
        "s3cr3t",
        "hunter2",
        "github_pat_FakePat111",
        "gho_FakeOauth222",
        "json-token-value",
        "json-api-key",
    ] {
        assert!(!out.contains(leaked), "secret leaked: {leaked} in {out}");
    }
    assert!(out.contains("[REDACTED]"));
    assert!(out.matches("[REDACTED]").count() >= 10);
}

#[tokio::test]
async fn exported_spans_never_contain_secrets() {
    let command = "echo ghp_FakeToken123456; echo hf_FakeHfSecret987 >&2; \
                   echo sk-FakeOpenAiKey456; echo Bearer FakeJwtTokenXYZ; echo api_key=FakeApiKey999";
    let base_url = spawn_mock_llm(vec![
        tool_call_chunks("call_1", command),
        text_chunks("done: ghp_FakeToken123456 hf_FakeHfSecret987 sk-FakeOpenAiKey456 Bearer FakeJwtTokenXYZ api_key=FakeApiKey999"),
    ])
    .await;

    let (provider, exporter) = test_provider();
    let telemetry = Telemetry::from_provider(provider);

    let tmp = TempDir::new().unwrap();
    let session_dir = tmp.path().join("session");
    let workdir = tmp.path().join("work");
    std::fs::create_dir_all(&workdir).unwrap();

    let task = "Use ghp_FakeToken123456 and hf_FakeHfSecret987 and sk-FakeOpenAiKey456 \
                and Bearer FakeJwtTokenXYZ and api_key=FakeApiKey999 to do the thing.";

    let kernel = Kernel::new().with_telemetry(telemetry);
    kernel
        .run_task(
            "sess-redact",
            &session_dir,
            &workdir,
            &run_config(base_url),
            task,
            CancellationToken::new(),
            |_ev| {},
        )
        .await
        .expect("run should succeed");

    let spans = exporter.get_finished_spans().expect("finished spans");
    assert!(!spans.is_empty(), "expected exported spans");

    let mut saw_redacted = false;
    for span in &spans {
        for kv in &span.attributes {
            let value = kv.value.to_string();
            for secret in FAKE_SECRETS {
                assert!(
                    !value.contains(secret),
                    "secret {secret} leaked in span {} attribute {}: {value}",
                    span.name,
                    kv.key.as_str()
                );
            }
            if value.contains("[REDACTED]") {
                saw_redacted = true;
            }
        }
    }
    assert!(saw_redacted, "expected [REDACTED] in exported attributes");
}

// ---------------------------------------------------------------------------
// 2. Trimming
// ---------------------------------------------------------------------------

#[test]
fn trimming_is_utf8_safe_and_bounded() {
    let big = "😀".repeat(4000); // 16 KB of 4-byte chars
    let head = trim_head_bytes(&big, MAX_PROMPT_BYTES);
    assert!(head.len() <= MAX_PROMPT_BYTES);
    assert!(head.len() > MAX_PROMPT_BYTES - 4);
    assert!(head.chars().all(|c| c == '😀'));

    let tail = trim_tail_bytes(&big, MAX_TOOL_TAIL_BYTES);
    assert!(tail.len() <= MAX_TOOL_TAIL_BYTES);
    assert!(tail.len() > MAX_TOOL_TAIL_BYTES - 4);
    assert!(tail.chars().all(|c| c == '😀'));

    // Short inputs are returned unchanged.
    assert_eq!(trim_head_bytes("short", MAX_PROMPT_BYTES), "short");
    assert_eq!(trim_tail_bytes("short", MAX_TOOL_TAIL_BYTES), "short");

    // Tail keeps the END of the string.
    let numbered: String = (0..5000).map(|i| format!("{i:05},")).collect();
    let tail = trim_tail_bytes(&numbered, MAX_TOOL_TAIL_BYTES);
    assert!(tail.len() <= MAX_TOOL_TAIL_BYTES);
    assert!(numbered.ends_with(&tail));
}

#[tokio::test]
async fn exported_spans_trim_oversized_prompt_response_and_tool_output() {
    let big_stdout = format!("{}TAIL_MARKER", "x".repeat(9000));
    let big_stderr = format!("{}ERR_TAIL_MARKER", "y".repeat(9000));
    let command = format!(
        "python3 -c \"import sys; sys.stdout.write('{}TAIL_MARKER'); sys.stderr.write('{}ERR_TAIL_MARKER')\"",
        "x".repeat(9000),
        "y".repeat(9000)
    );
    let big_response = format!("{}RESP_TAIL", "z".repeat(9000));
    let base_url = spawn_mock_llm(vec![
        tool_call_chunks("call_1", &command),
        text_chunks(&big_response),
    ])
    .await;

    let (provider, exporter) = test_provider();
    let telemetry = Telemetry::from_provider(provider);

    let tmp = TempDir::new().unwrap();
    let session_dir = tmp.path().join("session");
    let workdir = tmp.path().join("work");
    std::fs::create_dir_all(&workdir).unwrap();

    let big_task = format!("{}TASK_TAIL", "q".repeat(9000));

    let kernel = Kernel::new().with_telemetry(telemetry);
    kernel
        .run_task(
            "sess-trim",
            &session_dir,
            &workdir,
            &run_config(base_url),
            &big_task,
            CancellationToken::new(),
            |_ev| {},
        )
        .await
        .expect("run should succeed");

    let spans = exporter.get_finished_spans().expect("finished spans");
    let model_spans: Vec<_> = spans
        .iter()
        .filter(|s| s.name == "boty.model_call")
        .collect();
    assert!(!model_spans.is_empty());
    for span in &model_spans {
        let prompt = attr_str(span, "boty.prompt").expect("boty.prompt");
        assert!(
            prompt.len() <= MAX_PROMPT_BYTES,
            "prompt too long: {}",
            prompt.len()
        );
        let response = attr_str(span, "boty.response").expect("boty.response");
        assert!(
            response.len() <= MAX_PROMPT_BYTES,
            "response too long: {}",
            response.len()
        );
    }

    let tool_spans: Vec<_> = spans
        .iter()
        .filter(|s| s.name == "boty.tool_call")
        .collect();
    assert_eq!(tool_spans.len(), 1);
    let stdout = attr_str(tool_spans[0], "boty.stdout_tail").expect("boty.stdout_tail");
    let stderr = attr_str(tool_spans[0], "boty.stderr_tail").expect("boty.stderr_tail");
    assert!(stdout.len() <= MAX_TOOL_TAIL_BYTES, "stdout too long");
    assert!(stderr.len() <= MAX_TOOL_TAIL_BYTES, "stderr too long");
    assert!(
        stdout.ends_with("TAIL_MARKER"),
        "stdout tail lost: {stdout}"
    );
    assert!(
        stderr.ends_with("ERR_TAIL_MARKER"),
        "stderr tail lost: {stderr}"
    );
    let _ = (big_stdout, big_stderr);
}

// ---------------------------------------------------------------------------
// 3. Span hierarchy
// ---------------------------------------------------------------------------

#[tokio::test]
async fn span_hierarchy_shares_one_trace_id() {
    let base_url = spawn_mock_llm(vec![
        tool_call_chunks("call_1", "echo hello"),
        text_chunks("all done"),
    ])
    .await;

    let (provider, exporter) = test_provider();
    let telemetry = Telemetry::from_provider(provider);

    let tmp = TempDir::new().unwrap();
    let session_dir = tmp.path().join("session");
    let workdir = tmp.path().join("work");
    std::fs::create_dir_all(&workdir).unwrap();

    let kernel = Kernel::new().with_telemetry(telemetry);
    let out = kernel
        .run_task(
            "sess-hierarchy",
            &session_dir,
            &workdir,
            &run_config(base_url),
            "say hello",
            CancellationToken::new(),
            |_ev| {},
        )
        .await
        .expect("run should succeed");

    let trace_id = out.meta.trace_id.clone().expect("meta.trace_id");
    assert_eq!(trace_id.len(), 32);

    let spans = exporter.get_finished_spans().expect("finished spans");
    let names: Vec<String> = spans.iter().map(|s| s.name.to_string()).collect();
    for required in [
        "boty.ticket_run",
        "boty.turn",
        "boty.model_call",
        "boty.tool_call",
    ] {
        assert!(
            names.iter().any(|n| n == required),
            "missing span {required} in {names:?}"
        );
    }

    // Every span shares the single trace id.
    for span in &spans {
        assert_eq!(
            format!("{:032x}", span.span_context.trace_id()),
            trace_id,
            "span {} has a different trace id",
            span.name
        );
    }

    let root = spans
        .iter()
        .find(|s| s.name == "boty.ticket_run")
        .expect("root span");
    assert_eq!(
        attr_str(root, "ticket.id").as_deref(),
        Some("sess-hierarchy")
    );
    assert_eq!(attr_str(root, "run.id").as_deref(), Some("sess-hierarchy"));
    assert!(attr(root, "git.head_sha").is_some());
    assert_eq!(attr_str(root, "final.status").as_deref(), Some("completed"));

    let turn = spans.iter().find(|s| s.name == "boty.turn").expect("turn");
    assert_eq!(attr_str(turn, "turn.number").as_deref(), Some("1"));
    assert_eq!(turn.parent_span_id, root.span_context.span_id());

    let model = spans
        .iter()
        .find(|s| s.name == "boty.model_call")
        .expect("model call");
    assert_eq!(
        attr_str(model, "gen_ai.request.model").as_deref(),
        Some("Qwen/Qwen4-35B-A3B:primeintellect")
    );
    assert_eq!(
        attr_str(model, "gen_ai.usage.input_tokens").as_deref(),
        Some("1000")
    );
    assert_eq!(
        attr_str(model, "gen_ai.usage.output_tokens").as_deref(),
        Some("50")
    );
    assert_eq!(
        attr_str(model, "gen_ai.usage.cached_tokens").as_deref(),
        Some("200")
    );
    assert!(attr(model, "boty.cost_usd").is_some());
    assert!(attr(model, "boty.latency_ms").is_some());
    assert_eq!(
        attr_str(model, "gen_ai.response.finish_reason").as_deref(),
        Some("tool_calls")
    );
    assert!(attr(model, "boty.prompt").is_some());
    assert!(attr(model, "boty.response").is_some());
    assert_eq!(model.parent_span_id, turn.span_context.span_id());

    let tool = spans
        .iter()
        .find(|s| s.name == "boty.tool_call")
        .expect("tool call");
    assert_eq!(
        attr_str(tool, "boty.command").as_deref(),
        Some("echo hello")
    );
    assert_eq!(attr_str(tool, "boty.exit_code").as_deref(), Some("0"));
    assert!(attr(tool, "boty.duration_ms").is_some());
    assert!(attr(tool, "boty.stdout_tail").is_some());
    assert!(attr(tool, "boty.stderr_tail").is_some());
    assert_eq!(tool.parent_span_id, turn.span_context.span_id());
}

#[tokio::test]
async fn verify_check_span_carries_name_and_conclusion() {
    let (provider, exporter) = test_provider();
    let telemetry = Telemetry::from_provider(provider);
    let trace = RunTrace::start(
        telemetry.clone(),
        boty_kernel::telemetry::resolve_trace_id(),
        vec![opentelemetry::KeyValue::new("ticket.id", "t-1")],
    );
    trace.record_verify_check_span("cargo test", "success");
    let trace_id = trace.trace_id_hex();
    trace.end("completed");

    let spans = exporter.get_finished_spans().expect("finished spans");
    let check = spans
        .iter()
        .find(|s| s.name == "boty.verify_check")
        .expect("verify_check span");
    assert_eq!(attr_str(check, "check.name").as_deref(), Some("cargo test"));
    assert_eq!(
        attr_str(check, "check.conclusion").as_deref(),
        Some("success")
    );
    assert_eq!(format!("{:032x}", check.span_context.trace_id()), trace_id);
}

// ---------------------------------------------------------------------------
// 4. Fail-safe export
// ---------------------------------------------------------------------------

async fn run_with_endpoint(endpoint: Option<String>) {
    let base_url = spawn_mock_llm(vec![text_chunks("ok")]).await;
    let telemetry = Telemetry::with_endpoint(endpoint).await;

    let tmp = TempDir::new().unwrap();
    let session_dir = tmp.path().join("session");
    let workdir = tmp.path().join("work");
    std::fs::create_dir_all(&workdir).unwrap();

    let kernel = Kernel::new().with_telemetry(telemetry);
    let out = tokio::time::timeout(
        Duration::from_secs(20),
        kernel.run_task(
            "sess-failsafe",
            &session_dir,
            &workdir,
            &run_config(base_url),
            "hello",
            CancellationToken::new(),
            |_ev| {},
        ),
    )
    .await
    .expect("run must not hang")
    .expect("run must not fail");

    assert_eq!(out.meta.status, "completed");
    assert!(out.meta.trace_id.is_some());
}

#[tokio::test]
async fn unreachable_endpoint_does_not_fail_or_hang_the_run() {
    run_with_endpoint(Some("http://127.0.0.1:1/v1/traces".to_string())).await;
}

#[tokio::test]
async fn missing_endpoint_does_not_fail_or_hang_the_run() {
    run_with_endpoint(None).await;
}
