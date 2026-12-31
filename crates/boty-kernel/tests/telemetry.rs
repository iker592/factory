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
    fetch_access_token_from, redact_secrets, resolve_endpoint, trim_head_bytes, trim_tail_bytes,
    RedactingSpanExporter, RunTrace, Telemetry, TokenCache, DEFAULT_TELEMETRY_ENDPOINT,
    MAX_PROMPT_BYTES, MAX_TOOL_TAIL_BYTES,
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
        // Every test provider funnels through the SAME redaction choke point
        // production uses, so a leak can never hide behind a test-only path.
        .with_simple_exporter(RedactingSpanExporter::new(SharedInMemoryExporter {
            inner: exporter.clone(),
        }))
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

/// Mock LLM that always answers with `status` (e.g. 500) and a body.
async fn spawn_failing_mock_llm(status: u16, body: &'static str) -> String {
    let app = Router::new().route(
        "/v1/chat/completions",
        post(move || async move {
            (axum::http::StatusCode::from_u16(status).unwrap(), body).into_response()
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind failing mock llm");
    let addr: SocketAddr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://{addr}/v1")
}

/// Mock LLM that sleeps `delay` before streaming `chunks` (real durations).
async fn spawn_slow_mock_llm(chunks: Vec<Vec<String>>, delay: Duration) -> String {
    let state = Arc::new(Mutex::new((0usize, chunks)));
    let app = Router::new()
        .route(
            "/v1/chat/completions",
            post(move |Json(_body): Json<Value>| {
                let state = Arc::clone(&state);
                async move {
                    tokio::time::sleep(delay).await;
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
        .expect("bind slow mock llm");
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

fn named_tool_call_chunks(call_id: &str, name: &str, args: Value) -> Vec<String> {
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
                        "function": { "name": name, "arguments": args.to_string() }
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
                "prompt_tokens_details": { "cached_tokens": 0 }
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

#[test]
fn redact_secrets_covers_escaped_json_and_underscore_prefixed_tokens() {
    // Edge case 1: double-serialized JSON, quotes escaped with backslashes.
    let escaped_json = r#"escaped JSON: "{\"password\": \"escapedPasswordValue123\"}""#;
    let out = redact_secrets(escaped_json);
    assert!(
        !out.contains("escapedPasswordValue123"),
        "escaped JSON secret leaked: {out}"
    );
    assert!(out.contains("[REDACTED]"), "expected redaction in {out}");

    // Edge case 2: a known token prefix attached after an underscore.
    let prefixed = "prefix_hf_attachedTokenValue123456789";
    let out = redact_secrets(prefixed);
    assert!(
        !out.contains("attachedTokenValue123456789"),
        "underscore-prefixed token leaked: {out}"
    );
    assert!(out.contains("[REDACTED]"), "expected redaction in {out}");

    // Every known prefix must survive a preceding identifier character.
    for token in [
        "prefix_github_pat_attachedPatValue123456",
        "prefix_ghp_attachedGhpValue123456",
        "prefix_gho_attachedGhoValue123456",
        "prefix_hf_attachedHfValue123456",
        "prefix_secret_attachedSecretValue123456",
        "prefix_ntn_attachedNtnValue123456",
        "prefix_sk-attachedSkValue123456",
    ] {
        let out = redact_secrets(token);
        assert!(
            !out.contains("attached"),
            "underscore-prefixed token leaked: {out}"
        );
        assert!(out.contains("[REDACTED]"), "expected redaction in {out}");
    }

    // Short payloads after a prefix must not be redacted (normal English words).
    for word in [
        "disk-space",
        "risk-free",
        "secret_sauce",
        "hf_ok",
        "ghp_abc",
    ] {
        assert_eq!(redact_secrets(word), word, "over-redacted: {word}");
    }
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
// 1b. Structural redaction: exact env-var values + every attribute
// ---------------------------------------------------------------------------

const ENV_SECRETS: &[(&str, &str)] = &[
    ("HF_TOKEN", "hf_EnvHfTokenValue123456"),
    ("NOTION_TOKEN", "ntn_EnvNotionTokenValue987654"),
    ("FACTORY_GITHUB_TOKEN", "ghp_EnvFactoryGithubToken555"),
    ("BOTY_EXTRA_SECRET", "EnvExtraSecretValue777"),
];

/// Every string carried by a `SpanData`, flattened for leak scanning.
fn span_strings(span: &SpanData) -> Vec<String> {
    let mut out = vec![span.name.to_string()];
    for kv in &span.attributes {
        out.push(kv.value.to_string());
    }
    for event in span.events.events.iter() {
        out.push(event.name.to_string());
        for kv in &event.attributes {
            out.push(kv.value.to_string());
        }
    }
    if let opentelemetry::trace::Status::Error { description } = &span.status {
        out.push(description.to_string());
    }
    out
}

#[tokio::test]
async fn env_secret_values_and_patterns_never_reach_any_exported_span() {
    for (name, value) in ENV_SECRETS {
        std::env::set_var(name, value);
    }
    let hf = ENV_SECRETS[0].1;
    let notion = ENV_SECRETS[1].1;
    let gh = ENV_SECRETS[2].1;
    let extra = ENV_SECRETS[3].1;

    let command = format!(
        "echo {hf}; echo {notion} >&2; echo {gh}; echo {extra}; \
         echo ghp_PatternToken111; echo hf_PatternHf222; echo sk-PatternKey333; \
         echo secret_PatternNotion444; echo ntn_PatternNotion555; echo Bearer PatternJwt666"
    );
    let final_text = format!(
        "done {hf} {notion} {gh} {extra} ghp_PatternToken111 hf_PatternHf222 \
         sk-PatternKey333 secret_PatternNotion444 ntn_PatternNotion555 Bearer PatternJwt666"
    );
    let base_url = spawn_mock_llm(vec![
        tool_call_chunks("call_1", &command),
        text_chunks(&final_text),
    ])
    .await;

    let (provider, exporter) = test_provider();
    let telemetry = Telemetry::from_provider(provider);

    let tmp = TempDir::new().unwrap();
    let session_dir = tmp.path().join("session");
    let workdir = tmp.path().join("work");
    std::fs::create_dir_all(&workdir).unwrap();

    let task = format!(
        "Use {hf} and {notion} and {gh} and {extra} plus ghp_PatternToken111 \
         hf_PatternHf222 sk-PatternKey333 secret_PatternNotion444 ntn_PatternNotion555 \
         Bearer PatternJwt666 to do the thing."
    );

    let kernel = Kernel::new().with_telemetry(telemetry);
    kernel
        .run_task(
            "sess-env-redact",
            &session_dir,
            &workdir,
            &run_config(base_url),
            &task,
            CancellationToken::new(),
            |_ev| {},
        )
        .await
        .expect("run should succeed");

    // Root attributes `ticket.id` / `run.id` and `check.name` carry secrets
    // too: they must be redacted at export, never passed through.
    let (provider2, exporter2) = test_provider();
    let telemetry2 = Telemetry::from_provider(provider2);
    let trace = RunTrace::start(
        telemetry2.clone(),
        boty_kernel::telemetry::resolve_trace_id(),
        vec![
            opentelemetry::KeyValue::new("ticket.id", format!("ticket-{gh}")),
            opentelemetry::KeyValue::new("run.id", format!("run-{hf}")),
        ],
    );
    trace.record_verify_check_span(&format!("check-{notion}"), "success");
    trace.end("completed");

    let mut spans = exporter.get_finished_spans().expect("finished spans");
    spans.extend(exporter2.get_finished_spans().expect("finished spans"));
    assert!(!spans.is_empty(), "expected exported spans");

    let forbidden = [
        hf,
        notion,
        gh,
        extra,
        "ghp_PatternToken111",
        "hf_PatternHf222",
        "sk-PatternKey333",
        "secret_PatternNotion444",
        "ntn_PatternNotion555",
        "PatternJwt666",
    ];
    for span in &spans {
        for text in span_strings(span) {
            for secret in forbidden {
                assert!(
                    !text.contains(secret),
                    "secret {secret} leaked in span {}: {text}",
                    span.name
                );
            }
        }
    }

    // The check name was redacted, not dropped.
    let check = spans
        .iter()
        .find(|s| s.name == "boty.verify_check")
        .expect("verify_check span");
    let name = attr_str(check, "check.name").expect("check.name");
    assert!(
        name.contains("[REDACTED]"),
        "check.name not redacted: {name}"
    );

    for (name, _) in ENV_SECRETS {
        std::env::remove_var(name);
    }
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

// ---------------------------------------------------------------------------
// 5. Failed model calls get a span with error status
// ---------------------------------------------------------------------------

#[tokio::test]
async fn failed_model_call_exports_span_with_error_status() {
    let base_url = spawn_failing_mock_llm(500, "boom: ghp_FakeToken123456").await;

    let (provider, exporter) = test_provider();
    let telemetry = Telemetry::from_provider(provider);

    let tmp = TempDir::new().unwrap();
    let session_dir = tmp.path().join("session");
    let workdir = tmp.path().join("work");
    std::fs::create_dir_all(&workdir).unwrap();

    let kernel = Kernel::new().with_telemetry(telemetry);
    let err = kernel
        .run_task(
            "sess-failed-model",
            &session_dir,
            &workdir,
            &run_config(base_url),
            "do the thing",
            CancellationToken::new(),
            |_ev| {},
        )
        .await
        .expect_err("HTTP 500 must fail the run");
    assert!(err.to_string().contains("500"), "unexpected error: {err}");

    let spans = exporter.get_finished_spans().expect("finished spans");
    let model = spans
        .iter()
        .find(|s| s.name == "boty.model_call")
        .expect("failed model call must still export a boty.model_call span");
    match &model.status {
        opentelemetry::trace::Status::Error { description } => {
            assert!(
                description.contains("500"),
                "error description lost: {description}"
            );
            assert!(
                !description.contains("ghp_FakeToken123456"),
                "secret leaked in status description: {description}"
            );
        }
        other => panic!("expected Status::Error, got {other:?}"),
    }
    assert_eq!(
        attr_str(model, "gen_ai.request.model").as_deref(),
        Some("Qwen/Qwen4-35B-A3B:primeintellect")
    );
    assert!(attr(model, "boty.latency_ms").is_some());
    let prompt = attr_str(model, "boty.prompt").expect("boty.prompt");
    assert!(prompt.len() <= MAX_PROMPT_BYTES);
}

// ---------------------------------------------------------------------------
// 6. Spans start BEFORE the call: real durations, not ~0 ms
// ---------------------------------------------------------------------------

#[tokio::test]
async fn model_and_tool_spans_have_real_durations() {
    let base_url = spawn_slow_mock_llm(
        vec![
            tool_call_chunks("call_1", "sleep 0.05"),
            text_chunks("all done"),
        ],
        Duration::from_millis(40),
    )
    .await;

    let (provider, exporter) = test_provider();
    let telemetry = Telemetry::from_provider(provider);

    let tmp = TempDir::new().unwrap();
    let session_dir = tmp.path().join("session");
    let workdir = tmp.path().join("work");
    std::fs::create_dir_all(&workdir).unwrap();

    let kernel = Kernel::new().with_telemetry(telemetry);
    kernel
        .run_task(
            "sess-durations",
            &session_dir,
            &workdir,
            &run_config(base_url),
            "sleep a bit",
            CancellationToken::new(),
            |_ev| {},
        )
        .await
        .expect("run should succeed");

    let spans = exporter.get_finished_spans().expect("finished spans");
    let duration = |name: &str| -> Duration {
        let span = spans
            .iter()
            .find(|s| s.name == name)
            .unwrap_or_else(|| panic!("missing span {name}"));
        span.end_time
            .duration_since(span.start_time)
            .expect("end after start")
    };

    let model = duration("boty.model_call");
    assert!(
        model >= Duration::from_millis(25),
        "boty.model_call duration too small: {model:?}"
    );
    let tool = duration("boty.tool_call");
    assert!(
        tool >= Duration::from_millis(25),
        "boty.tool_call duration too small: {tool:?}"
    );
    let turn = duration("boty.turn");
    assert!(
        turn >= Duration::from_millis(25),
        "boty.turn duration too small: {turn:?}"
    );
    let root = duration("boty.ticket_run");
    assert!(
        root >= Duration::from_millis(25),
        "boty.ticket_run duration too small: {root:?}"
    );
}

// ---------------------------------------------------------------------------
// 7. The resource is redacted too (single choke point covers it)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default)]
struct ResourceCapturingExporter {
    resource: Arc<Mutex<Option<Resource>>>,
}

impl SpanExporter for ResourceCapturingExporter {
    fn export(
        &mut self,
        _batch: Vec<SpanData>,
    ) -> futures_util::future::BoxFuture<'static, ExportResult> {
        Box::pin(std::future::ready(Ok(())))
    }

    fn set_resource(&mut self, resource: &Resource) {
        *self.resource.lock().unwrap() = Some(resource.clone());
    }
}

#[test]
fn resource_attributes_are_redacted_by_the_choke_point() {
    let captured = ResourceCapturingExporter::default();
    let mut exporter = RedactingSpanExporter::new(captured.clone());
    exporter.set_resource(&Resource::new(vec![
        opentelemetry::KeyValue::new("service.name", "boty-kernel"),
        opentelemetry::KeyValue::new("boty.ticket_id", "ticket-ghp_FakeToken123456"),
        opentelemetry::KeyValue::new("boty.run_id", "run-hf_FakeHfSecret987"),
    ]));

    let resource = captured.resource.lock().unwrap().clone().expect("resource");
    let mut saw_redacted = false;
    for (key, value) in resource.iter() {
        let text = value.to_string();
        assert!(
            !text.contains("ghp_FakeToken123456") && !text.contains("hf_FakeHfSecret987"),
            "secret leaked in resource attribute {}: {text}",
            key.as_str()
        );
        if text.contains("[REDACTED]") {
            saw_redacted = true;
        }
    }
    assert!(saw_redacted, "expected [REDACTED] in resource attributes");
}

// ---------------------------------------------------------------------------
// 8. Tracing is on by default when running in GCP
// ---------------------------------------------------------------------------

/// Serializes the env-mutating endpoint tests (process env is global).
static ENV_LOCK: Mutex<()> = Mutex::new(());

const TRACE_ENV_KEYS: &[&str] = &[
    "BOTY_TRACE_ENABLED",
    "GCP_PROJECT_ID",
    "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
    "OTEL_EXPORTER_OTLP_ENDPOINT",
];

/// Snapshot the trace-related env vars, run `f`, then restore them exactly.
fn with_trace_env<R>(set: &[(&str, &str)], f: impl FnOnce() -> R) -> R {
    let saved: Vec<(&str, Option<String>)> = TRACE_ENV_KEYS
        .iter()
        .map(|k| (*k, std::env::var(k).ok()))
        .collect();
    for key in TRACE_ENV_KEYS {
        std::env::remove_var(key);
    }
    for (key, value) in set {
        std::env::set_var(key, value);
    }
    let out = f();
    for (key, value) in saved {
        match value {
            Some(v) => std::env::set_var(key, v),
            None => std::env::remove_var(key),
        }
    }
    out
}

#[test]
fn tracing_is_on_by_default_in_gcp_without_boty_trace_enabled() {
    let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    // Production-shaped env: GCP project present, BOTY_TRACE_ENABLED unset,
    // no explicit OTLP endpoint.
    let endpoint = with_trace_env(&[("GCP_PROJECT_ID", "fake-gcp-project")], resolve_endpoint);
    assert_eq!(endpoint.as_deref(), Some(DEFAULT_TELEMETRY_ENDPOINT));
}

#[test]
fn tracing_stays_off_when_boty_trace_enabled_is_false_even_in_gcp() {
    let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let endpoint = with_trace_env(
        &[
            ("GCP_PROJECT_ID", "fake-gcp-project"),
            ("BOTY_TRACE_ENABLED", "false"),
        ],
        resolve_endpoint,
    );
    assert_eq!(endpoint, None);
}

#[test]
fn tracing_stays_off_locally_without_a_gcp_project() {
    let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    assert_eq!(with_trace_env(&[], resolve_endpoint), None);
    // An empty GCP_PROJECT_ID is treated as unset.
    assert_eq!(
        with_trace_env(&[("GCP_PROJECT_ID", "   ")], resolve_endpoint),
        None
    );
}

/// Edit-tool calls get a `boty.edit_call` span with name, path, bytes changed
/// and outcome, and its attributes are redacted through the single choke point.
#[tokio::test]
async fn edit_call_span_is_recorded_and_redacted() {
    let secret_path = "ghp_FakeToken123456.txt";
    let base_url = spawn_mock_llm(vec![
        named_tool_call_chunks(
            "call_edit",
            "edit",
            json!({
                "path": secret_path,
                "create": true,
                "content": "hello\n"
            }),
        ),
        text_chunks("done"),
    ])
    .await;

    let (provider, exporter) = test_provider();
    let telemetry = Telemetry::from_provider(provider);

    let tmp = TempDir::new().unwrap();
    let session_dir = tmp.path().join("session");
    let workdir = tmp.path().join("work");
    std::fs::create_dir_all(&workdir).unwrap();

    let mut config = run_config(base_url);
    config.mode = boty_kernel::config::Mode::Standard;

    Kernel::new()
        .with_telemetry(telemetry)
        .run_task(
            "sess-edit-span",
            &session_dir,
            &workdir,
            &config,
            "create a file",
            CancellationToken::new(),
            |_ev| {},
        )
        .await
        .expect("run should succeed");

    let spans = exporter.get_finished_spans().expect("finished spans");
    let edit = spans
        .iter()
        .find(|s| s.name == "boty.edit_call")
        .expect("boty.edit_call span");
    assert_eq!(attr_str(edit, "boty.edit.name").as_deref(), Some("create"));
    assert_eq!(attr_str(edit, "boty.edit.outcome").as_deref(), Some("ok"));
    assert_eq!(
        attr_str(edit, "boty.edit.bytes_changed").as_deref(),
        Some("6")
    );
    let path = attr_str(edit, "boty.edit.path").expect("path attribute");
    assert!(
        !path.contains("ghp_FakeToken123456"),
        "path attribute leaked a secret: {path}"
    );
    assert!(
        path.contains(".txt"),
        "path attribute lost the file: {path}"
    );
}

// ---------------------------------------------------------------------------
// 9. A failed OTLP export (HTTP 403) surfaces as a structured run warning
// ---------------------------------------------------------------------------

/// Mock OTLP collector that rejects every export with HTTP 403, exactly like
/// Google Telemetry does when the bearer token is missing or stale.
async fn spawn_otlp_403_collector() -> (String, Arc<Mutex<usize>>) {
    let hits = Arc::new(Mutex::new(0usize));
    let counter = Arc::clone(&hits);
    let app = Router::new().route(
        "/v1/traces",
        post(move || {
            let counter = Arc::clone(&counter);
            async move {
                *counter.lock().unwrap() += 1;
                (
                    axum::http::StatusCode::FORBIDDEN,
                    "PERMISSION_DENIED: no valid bearer token",
                )
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock otlp collector");
    let addr: SocketAddr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}/v1/traces"), hits)
}

#[tokio::test]
async fn otlp_403_export_failure_surfaces_as_a_run_warning() {
    let (otlp_endpoint, hits) = spawn_otlp_403_collector().await;
    let base_url = spawn_mock_llm(vec![text_chunks("all done")]).await;

    let telemetry = Telemetry::with_endpoint(Some(otlp_endpoint)).await;
    assert!(
        telemetry.is_exporting(),
        "an explicit OTLP endpoint must produce an exporting telemetry handle"
    );

    let tmp = TempDir::new().unwrap();
    let session_dir = tmp.path().join("session");
    let workdir = tmp.path().join("work");
    std::fs::create_dir_all(&workdir).unwrap();

    let mut config = run_config(base_url);
    config.mode = boty_kernel::config::Mode::Standard;

    let events: Arc<Mutex<Vec<boty_kernel::events::KernelEvent>>> =
        Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&events);

    Kernel::new()
        .with_telemetry(telemetry.clone())
        .run_task(
            "sess-otlp-403",
            &session_dir,
            &workdir,
            &config,
            "say hello",
            CancellationToken::new(),
            move |ev| sink.lock().unwrap().push(ev),
        )
        .await
        .expect("run should succeed even when telemetry export fails");

    assert!(
        *hits.lock().unwrap() > 0,
        "the exporter should have attempted at least one OTLP export"
    );

    let warnings = telemetry.export_warnings();
    assert!(
        !warnings.is_empty(),
        "a failed OTLP export must record a warning"
    );
    assert!(
        warnings.iter().any(|w| w.contains("403")),
        "the warning must name the HTTP 403 failure, got {warnings:?}"
    );

    let done_warnings = events
        .lock()
        .unwrap()
        .iter()
        .find_map(|ev| match ev {
            boty_kernel::events::KernelEvent::Done { warnings, .. } => Some(warnings.clone()),
            _ => None,
        })
        .expect("a Done event must be emitted");
    assert!(
        !done_warnings.is_empty(),
        "the Done event must carry the OTLP export warning"
    );
    assert!(
        done_warnings.iter().any(|w| w.contains("403")),
        "the Done event warning must name the HTTP 403 failure, got {done_warnings:?}"
    );
}

// ---------------------------------------------------------------------------
// 10. One shared 2s deadline for the whole token fetch/refresh retry loop
// ---------------------------------------------------------------------------

/// Mock metadata server that never answers (hangs past any client timeout).
async fn spawn_hanging_metadata_server() -> String {
    let app = Router::new().route(
        "/token",
        axum::routing::get(|| async {
            tokio::time::sleep(Duration::from_secs(30)).await;
            (axum::http::StatusCode::OK, "{}")
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind hanging metadata server");
    let addr: SocketAddr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://{addr}/token")
}

#[tokio::test]
async fn token_fetch_retries_share_one_two_second_deadline() {
    let url = spawn_hanging_metadata_server().await;
    let started = std::time::Instant::now();
    let token = fetch_access_token_from(&url).await;
    let elapsed = started.elapsed();

    assert!(token.is_none(), "a hanging metadata server yields no token");
    // The whole retry loop (3 attempts + backoff) must fit in ONE ~2s budget,
    // not 3 x 2s + backoff (~6.45s).
    assert!(
        elapsed < Duration::from_millis(3_000),
        "token fetch retries must share one 2s deadline, took {elapsed:?}"
    );
}

// ---------------------------------------------------------------------------
// 11. A failed token fetch is cached briefly (no metadata hammering)
// ---------------------------------------------------------------------------

/// Mock metadata server that always fails, counting every hit.
async fn spawn_failing_metadata_server() -> (String, Arc<Mutex<usize>>) {
    let hits = Arc::new(Mutex::new(0usize));
    let counter = Arc::clone(&hits);
    let app = Router::new().route(
        "/token",
        axum::routing::get(move || {
            let counter = Arc::clone(&counter);
            async move {
                *counter.lock().unwrap() += 1;
                (axum::http::StatusCode::INTERNAL_SERVER_ERROR, "boom")
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind failing metadata server");
    let addr: SocketAddr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}/token"), hits)
}

#[tokio::test]
async fn failed_token_fetch_is_cached_during_cooldown() {
    let (url, hits) = spawn_failing_metadata_server().await;
    let cache = TokenCache::with_metadata_url(url);

    assert!(cache.get_or_refresh().await.is_none());
    let after_first = *hits.lock().unwrap();
    assert!(
        after_first > 0,
        "the first refresh must hit the metadata endpoint"
    );

    // A second export during the cooldown must NOT re-hit the metadata server.
    assert!(cache.get_or_refresh().await.is_none());
    assert_eq!(
        *hits.lock().unwrap(),
        after_first,
        "a second token refresh during the failure cooldown must not re-hit the metadata server"
    );
}
