use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::sse::{Event as SseEvent, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::StreamExt;
use ratatui::backend::TestBackend;
use ratatui::Terminal;
use serde::Deserialize;
use serde_json::{json, Value};
use tempfile::TempDir;

use boty_kernel::config::RunConfig;
use boty_kernel::server::{build_router, ServerState, DEFAULT_TICKET_TTL_SECS};
use boty_tui::app::{AppState, SessionStatus};
use boty_tui::client::{ClientError, GatewayClient};
use boty_tui::events::{ActionResponse, CreateSessionResponse, StreamEvent};
use boty_tui::headless;
use boty_tui::ui;

type MockLlmHandler = Arc<dyn Fn(usize, Value) -> Vec<String> + Send + Sync>;

#[derive(Clone)]
struct MockLlmState {
    calls: Arc<AtomicUsize>,
    handler: MockLlmHandler,
}

async fn spawn_mock_llm(handler: MockLlmHandler) -> String {
    let state = MockLlmState {
        calls: Arc::new(AtomicUsize::new(0)),
        handler,
    };
    let app = Router::new()
        .route("/v1/chat/completions", post(handle_mock_llm))
        .with_state(state);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock llm");
    let addr: SocketAddr = listener.local_addr().expect("mock llm addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://{addr}/v1")
}

async fn handle_mock_llm(State(state): State<MockLlmState>, Json(body): Json<Value>) -> Response {
    let idx = state.calls.fetch_add(1, Ordering::SeqCst);
    let chunks = (state.handler)(idx, body);
    let stream = futures_util::stream::iter(
        chunks
            .into_iter()
            .map(|c| Ok::<SseEvent, Infallible>(SseEvent::default().data(c))),
    );
    Sse::new(stream).into_response()
}

fn chat_tool_call_chunks(call_id: &str, command: &str) -> Vec<String> {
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
                "prompt_tokens": 120,
                "completion_tokens": 20,
                "prompt_tokens_details": { "cached_tokens": 40 }
            }
        })
        .to_string(),
        "[DONE]".to_string(),
    ]
}

fn chat_text_chunks(deltas: &[&str]) -> Vec<String> {
    let mut out: Vec<String> = deltas
        .iter()
        .map(|d| {
            json!({
                "id": "chatcmpl-text",
                "object": "chat.completion.chunk",
                "choices": [{
                    "index": 0,
                    "delta": { "role": "assistant", "content": d },
                    "finish_reason": null
                }]
            })
            .to_string()
        })
        .collect();
    out.push(
        json!({
            "id": "chatcmpl-text",
            "object": "chat.completion.chunk",
            "choices": [{ "index": 0, "delta": {}, "finish_reason": "stop" }],
            "usage": {
                "prompt_tokens": 200,
                "completion_tokens": 30,
                "prompt_tokens_details": { "cached_tokens": 100 }
            }
        })
        .to_string(),
    );
    out.push("[DONE]".to_string());
    out
}

async fn spawn_kernel_server(sessions_root: std::path::PathBuf) -> String {
    let state = ServerState::new(sessions_root, DEFAULT_TICKET_TTL_SECS);
    let app = build_router(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind kernel server");
    let addr = listener.local_addr().expect("kernel server addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://{addr}")
}

fn mock_run_config(llm_base_url: String) -> RunConfig {
    RunConfig {
        base_url: llm_base_url,
        model: "mock-model".to_string(),
        api_key: Some("test-key".to_string()),
        context_window: Some(128_000),
        max_turns: 8,
        ..RunConfig::default()
    }
}

fn render_to_string(app: &mut AppState, width: u16, height: u16) -> String {
    let backend = TestBackend::new(width, height);
    let mut terminal = Terminal::new(backend).expect("create test terminal");
    terminal
        .draw(|frame| ui::render(frame, app))
        .expect("draw ui");
    let buf = terminal.backend().buffer();
    let mut text = String::new();
    for y in 0..buf.area.height {
        for x in 0..buf.area.width {
            text.push_str(buf[(x, y)].symbol());
        }
        text.push('\n');
    }
    text
}

#[tokio::test]
async fn boty_tui_streams_full_turn_from_in_process_kernel_server() {
    let llm_url = spawn_mock_llm(Arc::new(|call, _body| match call {
        0 => chat_tool_call_chunks("call_1", "echo hello_cloud && echo warn_stderr >&2"),
        _ => chat_text_chunks(&["Cloud ", "task ", "complete."]),
    }))
    .await;

    let tmp = TempDir::new().expect("tempdir");
    let workdir = tmp.path().join("work");
    std::fs::create_dir_all(&workdir).expect("create workdir");
    let gateway_url = spawn_kernel_server(tmp.path().join("sessions")).await;

    let client = GatewayClient::new(gateway_url.clone(), None);
    let session = client
        .create_session(Some(json!({
            "workdir": workdir,
            "config": mock_run_config(llm_url),
        })))
        .await
        .expect("create session");

    let mut stream = client
        .connect_stream(&session)
        .await
        .expect("connect ticketed SSE stream");

    let submit = client
        .submit_message(&session.session_id, "run a smoke command")
        .await
        .expect("submit message");
    assert_eq!(submit.status, "started");

    let mut app = AppState::new(gateway_url, session.session_id.clone());
    app.stream_connected = true;
    app.push_user_message("run a smoke command".to_string());

    let mut saw_tool_start = false;
    let mut saw_tool_output = false;
    let mut saw_tool_end = false;
    let mut saw_meter = false;
    let mut saw_token_delta = false;
    let mut saw_done = false;

    let collect = tokio::time::timeout(Duration::from_secs(10), async {
        while let Some(item) = stream.next().await {
            let ev = item.expect("valid SSE event");
            match &ev {
                StreamEvent::ToolStart { .. } => saw_tool_start = true,
                StreamEvent::ToolOutput { .. } => saw_tool_output = true,
                StreamEvent::ToolEnd { exit_code, .. } => {
                    assert_eq!(*exit_code, Some(0));
                    saw_tool_end = true;
                }
                StreamEvent::Meter { .. } => saw_meter = true,
                StreamEvent::TokenDelta { .. } => saw_token_delta = true,
                StreamEvent::Done { stop_reason, .. } => {
                    assert_eq!(stop_reason, "completed");
                    saw_done = true;
                    app.apply_event(ev);
                    break;
                }
                _ => {}
            }
            app.apply_event(ev);
        }
    })
    .await;

    assert!(collect.is_ok(), "timed out waiting for SSE events");
    assert!(saw_tool_start, "expected tool_start");
    assert!(saw_tool_output, "expected tool_output");
    assert!(saw_tool_end, "expected tool_end");
    assert!(saw_meter, "expected meter");
    assert!(saw_token_delta, "expected token_delta");
    assert!(saw_done, "expected done");
    assert_eq!(app.status, SessionStatus::Idle);

    let screen = render_to_string(&mut app, 120, 35);
    assert!(screen.contains("Cloud task complete."), "screen:\n{screen}");
    assert!(
        screen.contains("echo hello_cloud && echo warn_stderr >&2"),
        "screen:\n{screen}"
    );
    assert!(screen.contains("hello_cloud"), "screen:\n{screen}");
    assert!(screen.contains("warn_stderr"), "screen:\n{screen}");
    assert!(screen.contains("exit 0"), "screen:\n{screen}");
    assert!(screen.contains("turn 2 | ctx "), "screen:\n{screen}");
}

#[tokio::test]
async fn boty_tui_headless_mode_streams_full_session_to_writer() {
    let llm_url = spawn_mock_llm(Arc::new(|call, _body| match call {
        0 => chat_tool_call_chunks("call_h1", "echo headless_ok"),
        _ => chat_text_chunks(&["Headless ", "finished."]),
    }))
    .await;

    let tmp = TempDir::new().expect("tempdir");
    let workdir = tmp.path().join("work");
    std::fs::create_dir_all(&workdir).expect("create workdir");
    let kernel_url = spawn_kernel_server(tmp.path().join("sessions")).await;

    // Thin gateway proxy that injects the test RunConfig on POST /api/sessions
    // while forwarding all other endpoints verbatim to the real boty-kernel server.
    #[derive(Clone)]
    struct ProxyState {
        upstream: String,
        workdir: std::path::PathBuf,
        config: RunConfig,
        http: reqwest::Client,
    }

    let proxy_state = ProxyState {
        upstream: kernel_url,
        workdir,
        config: mock_run_config(llm_url),
        http: reqwest::Client::new(),
    };

    let proxy_app = Router::new()
        .route(
            "/api/sessions",
            post(|State(st): State<ProxyState>| async move {
                let resp = st
                    .http
                    .post(format!("{}/api/sessions", st.upstream))
                    .json(&json!({
                        "workdir": st.workdir,
                        "config": st.config,
                    }))
                    .send()
                    .await
                    .expect("proxy create session");
                let status = resp.status();
                let body: CreateSessionResponse = resp.json().await.expect("parse session");
                (status, Json(body))
            }),
        )
        .route(
            "/api/sessions/:id/messages",
            post(
                |State(st): State<ProxyState>,
                 AxumPath(id): AxumPath<String>,
                 Json(body): Json<Value>| async move {
                    let resp = st
                        .http
                        .post(format!("{}/api/sessions/{id}/messages", st.upstream))
                        .json(&body)
                        .send()
                        .await
                        .expect("proxy submit");
                    let status = resp.status();
                    let out: ActionResponse = resp.json().await.expect("parse action");
                    (status, Json(out))
                },
            ),
        )
        .route(
            "/api/sessions/:id/stream",
            get(
                |State(st): State<ProxyState>,
                 AxumPath(id): AxumPath<String>,
                 Query(q): Query<std::collections::HashMap<String, String>>| async move {
                    let ticket = q.get("ticket").cloned().unwrap_or_default();
                    let resp = st
                        .http
                        .get(format!(
                            "{}/api/sessions/{id}/stream?ticket={ticket}",
                            st.upstream
                        ))
                        .send()
                        .await
                        .expect("proxy stream");
                    let body = axum::body::Body::from_stream(resp.bytes_stream());
                    Response::builder()
                        .status(StatusCode::OK)
                        .header("content-type", "text/event-stream")
                        .body(body)
                        .expect("build stream response")
                },
            ),
        )
        .with_state(proxy_state);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind proxy");
    let proxy_addr = listener.local_addr().expect("proxy addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, proxy_app).await;
    });

    let client = GatewayClient::new(format!("http://{proxy_addr}"), None);
    let mut output = Vec::new();
    tokio::time::timeout(
        Duration::from_secs(10),
        headless::run_headless_with_writer(&client, "smoke test headless", &mut output),
    )
    .await
    .expect("headless did not time out")
    .expect("headless succeeded");

    let text = String::from_utf8(output).expect("utf8 output");
    assert!(
        text.contains("[tool:bash] $ echo headless_ok"),
        "out:\n{text}"
    );
    assert!(text.contains("headless_ok"), "out:\n{text}");
    assert!(text.contains("[tool:end] exit=0"), "out:\n{text}");
    assert!(text.contains("[meter]"), "out:\n{text}");
    assert!(text.contains("Headless finished."), "out:\n{text}");
    assert!(
        text.contains("[done] stop_reason=completed"),
        "out:\n{text}"
    );
}

#[tokio::test]
async fn boty_tui_cancel_aborts_running_tool_in_kernel_server() {
    let llm_url = spawn_mock_llm(Arc::new(|_call, _body| {
        chat_tool_call_chunks("call_sleep", "sleep 30")
    }))
    .await;

    let tmp = TempDir::new().expect("tempdir");
    let workdir = tmp.path().join("work");
    std::fs::create_dir_all(&workdir).expect("create workdir");
    let gateway_url = spawn_kernel_server(tmp.path().join("sessions")).await;

    let client = GatewayClient::new(gateway_url, None);
    let session = client
        .create_session(Some(json!({
            "workdir": workdir,
            "config": mock_run_config(llm_url),
        })))
        .await
        .expect("create session");

    let mut stream = client
        .connect_stream(&session)
        .await
        .expect("connect stream");

    client
        .submit_message(&session.session_id, "sleep forever")
        .await
        .expect("submit message");

    let started = Instant::now();
    let mut saw_cancelled_tool = false;
    let mut saw_cancelled_done = false;

    let res = tokio::time::timeout(Duration::from_secs(6), async {
        while let Some(item) = stream.next().await {
            let ev = item.expect("valid SSE event");
            match ev {
                StreamEvent::ToolStart { .. } => {
                    let cancel = client
                        .cancel_session(&session.session_id)
                        .await
                        .expect("cancel request");
                    assert_eq!(cancel.status, "cancelled");
                }
                StreamEvent::ToolEnd { cancelled, .. } => {
                    if cancelled {
                        saw_cancelled_tool = true;
                    }
                }
                StreamEvent::Done { stop_reason, .. } => {
                    if stop_reason == "cancelled" {
                        saw_cancelled_done = true;
                    }
                    break;
                }
                _ => {}
            }
        }
    })
    .await;

    assert!(res.is_ok(), "cancel took too long");
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "expected prompt cancellation, took {:?}",
        started.elapsed()
    );
    assert!(saw_cancelled_tool, "expected cancelled tool_end");
    assert!(saw_cancelled_done, "expected cancelled done");
}

#[tokio::test]
async fn boty_tui_sends_bearer_auth_and_renders_transcript_edited_and_error() {
    const EXPECTED_TOKEN: &str = "iam-test-token";
    const EXPECTED_TICKET: &str = "scoped-ticket-xyz";

    #[derive(Clone)]
    struct AuthGatewayState {
        saw_cancel: Arc<AtomicBool>,
    }

    #[derive(Deserialize)]
    struct TicketQuery {
        ticket: Option<String>,
    }

    fn check_auth(headers: &HeaderMap) -> Result<(), StatusCode> {
        let ok = headers
            .get(axum::http::header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            == Some("Bearer iam-test-token");
        if ok {
            Ok(())
        } else {
            Err(StatusCode::UNAUTHORIZED)
        }
    }

    let state = AuthGatewayState {
        saw_cancel: Arc::new(AtomicBool::new(false)),
    };

    let app = Router::new()
        .route(
            "/api/sessions",
            post(|headers: HeaderMap| async move {
                check_auth(&headers)?;
                Ok::<_, StatusCode>((
                    StatusCode::CREATED,
                    Json(CreateSessionResponse {
                        session_id: "sess-auth-1".to_string(),
                        ticket: EXPECTED_TICKET.to_string(),
                        stream_url: format!(
                            "/api/sessions/sess-auth-1/stream?ticket={EXPECTED_TICKET}"
                        ),
                        expires_at_ms: 9_999_999_999_999,
                    }),
                ))
            }),
        )
        .route(
            "/api/sessions/:id/messages",
            post(
                |headers: HeaderMap, AxumPath(id): AxumPath<String>| async move {
                    check_auth(&headers)?;
                    Ok::<_, StatusCode>((
                        StatusCode::ACCEPTED,
                        Json(ActionResponse {
                            status: "started".to_string(),
                            session_id: id,
                        }),
                    ))
                },
            ),
        )
        .route(
            "/api/sessions/:id/cancel",
            post(
                |State(st): State<AuthGatewayState>,
                 headers: HeaderMap,
                 AxumPath(id): AxumPath<String>| async move {
                    check_auth(&headers)?;
                    st.saw_cancel.store(true, Ordering::SeqCst);
                    Ok::<_, StatusCode>((
                        StatusCode::OK,
                        Json(ActionResponse {
                            status: "cancelled".to_string(),
                            session_id: id,
                        }),
                    ))
                },
            ),
        )
        .route(
            "/api/sessions/:id/stream",
            get(
                |headers: HeaderMap, Query(q): Query<TicketQuery>| async move {
                    check_auth(&headers)?;
                    if q.ticket.as_deref() != Some(EXPECTED_TICKET) {
                        return Err(StatusCode::FORBIDDEN);
                    }
                    let events = vec![
                        StreamEvent::TranscriptEdited {
                            turn: 1,
                            previous_sha256: "aaa".to_string(),
                            new_sha256: "bbb".to_string(),
                            message_count: 4,
                            reverted: false,
                            reason: Some("pruned old logs".to_string()),
                        },
                        StreamEvent::Error {
                            message: "upstream provider rate limit".to_string(),
                        },
                    ];
                    let sse = futures_util::stream::iter(events.into_iter().map(|ev| {
                        let data = serde_json::to_string(&ev).unwrap();
                        Ok::<SseEvent, Infallible>(SseEvent::default().data(data))
                    }));
                    Ok::<_, StatusCode>(Sse::new(sse).into_response())
                },
            ),
        )
        .with_state(state.clone());

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind auth mock gateway");
    let addr = listener.local_addr().expect("auth gateway addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    let gw_url = format!("http://{addr}");

    // Unauthenticated client must be rejected with 401.
    let unauth = GatewayClient::new(gw_url.clone(), None);
    let err = unauth.create_session(None).await.unwrap_err();
    assert!(matches!(
        err,
        ClientError::GatewayStatus {
            status: StatusCode::UNAUTHORIZED,
            ..
        }
    ));

    // Authenticated client succeeds across all endpoints.
    let client = GatewayClient::new(gw_url.clone(), Some(EXPECTED_TOKEN.to_string()));
    let session = client.create_session(None).await.expect("auth create");
    let mut stream = client.connect_stream(&session).await.expect("auth stream");
    client
        .submit_message(&session.session_id, "hi")
        .await
        .expect("auth submit");
    client
        .cancel_session(&session.session_id)
        .await
        .expect("auth cancel");
    assert!(state.saw_cancel.load(Ordering::SeqCst));

    let mut app_state = AppState::new(gw_url, session.session_id);
    app_state.stream_connected = true;
    while let Some(item) = stream.next().await {
        app_state.apply_event(item.expect("valid event"));
    }

    assert_eq!(app_state.status, SessionStatus::Error);
    let screen = render_to_string(&mut app_state, 120, 24);
    assert!(screen.contains("transcript edited"), "screen:\n{screen}");
    assert!(screen.contains("pruned old logs"), "screen:\n{screen}");
    assert!(
        screen.contains("upstream provider rate limit"),
        "screen:\n{screen}"
    );
}
