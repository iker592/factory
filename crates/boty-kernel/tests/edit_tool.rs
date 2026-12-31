//! Edit-tool integration tests: mode flag, search-and-replace through the
//! kernel, path-escape refusal, and a long in-place edit driven by many small
//! edit calls under a small `max_tokens`.

use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use axum::extract::State;
use axum::response::sse::{Event as SseEvent, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use serde_json::{json, Value};
use tempfile::TempDir;
use tokio_util::sync::CancellationToken;

use boty_kernel::config::{Mode, RunConfig};
use boty_kernel::kernel::Kernel;

type HandlerFn = Arc<dyn Fn(usize, Value) -> Vec<String> + Send + Sync>;

#[derive(Clone)]
struct MockState {
    call_count: Arc<AtomicUsize>,
    recorded: Arc<Mutex<Vec<Value>>>,
    handler: HandlerFn,
}

async fn spawn_mock_llm(handler: HandlerFn) -> (String, Arc<Mutex<Vec<Value>>>) {
    let recorded = Arc::new(Mutex::new(Vec::new()));
    let state = MockState {
        call_count: Arc::new(AtomicUsize::new(0)),
        recorded: Arc::clone(&recorded),
        handler,
    };
    let app = Router::new()
        .route("/v1/chat/completions", post(handle))
        .with_state(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr: SocketAddr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}/v1"), recorded)
}

async fn handle(State(state): State<MockState>, Json(body): Json<Value>) -> Response {
    let idx = state.call_count.fetch_add(1, Ordering::SeqCst);
    state.recorded.lock().unwrap().push(body.clone());
    let chunks = (state.handler)(idx, body);
    let stream = futures_util::stream::iter(
        chunks
            .into_iter()
            .map(|c| Ok::<SseEvent, std::convert::Infallible>(SseEvent::default().data(c))),
    );
    Sse::new(stream).into_response()
}

fn tool_call_chunks(call_id: &str, name: &str, args: Value) -> Vec<String> {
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

fn text_chunks(text: &str) -> Vec<String> {
    vec![
        json!({
            "id": "chatcmpl-final",
            "object": "chat.completion.chunk",
            "choices": [{ "index": 0, "delta": { "content": text }, "finish_reason": null }]
        })
        .to_string(),
        json!({
            "id": "chatcmpl-final",
            "object": "chat.completion.chunk",
            "choices": [{ "index": 0, "delta": {}, "finish_reason": "stop" }],
            "usage": {
                "prompt_tokens": 1000,
                "completion_tokens": 20,
                "prompt_tokens_details": { "cached_tokens": 0 }
            }
        })
        .to_string(),
        "[DONE]".to_string(),
    ]
}

fn tool_names(req: &Value) -> Vec<String> {
    req["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["function"]["name"].as_str().unwrap().to_string())
        .collect()
}

async fn run(
    workdir: &std::path::Path,
    session_dir: &std::path::Path,
    config: RunConfig,
) -> boty_kernel::kernel::RunOutput {
    Kernel::new()
        .run_task(
            "sess-edit",
            session_dir,
            workdir,
            &config,
            "edit the files",
            CancellationToken::new(),
            |_ev| {},
        )
        .await
        .expect("kernel run")
}

/// The mode flag switches the tool list sent to the model.
#[tokio::test]
async fn test_mode_flag_switches_tool_list() {
    let (base_url, recorded) = spawn_mock_llm(Arc::new(|_idx, _req| text_chunks("done"))).await;
    let tmp = TempDir::new().unwrap();
    let workdir = tmp.path().join("work");
    std::fs::create_dir_all(&workdir).unwrap();

    let freehand = RunConfig {
        base_url: base_url.clone(),
        api_key: Some("k".to_string()),
        mode: Mode::Freehand,
        ..RunConfig::default()
    };
    run(&workdir, &tmp.path().join("s1"), freehand).await;

    let standard = RunConfig {
        base_url: base_url.clone(),
        api_key: Some("k".to_string()),
        mode: Mode::Standard,
        ..RunConfig::default()
    };
    run(&workdir, &tmp.path().join("s2"), standard).await;

    let reqs = recorded.lock().unwrap();
    assert_eq!(tool_names(&reqs[0]), vec!["bash".to_string()]);
    assert_eq!(
        tool_names(&reqs[1]),
        vec!["bash".to_string(), "edit".to_string()]
    );
    // The edit tool carries a JSON schema with the expected properties.
    let params = &reqs[1]["tools"][1]["function"]["parameters"];
    assert_eq!(params["type"], "object");
    assert!(params["properties"]["old_string"].is_object());
    assert!(params["properties"]["new_string"].is_object());
    assert!(params["properties"]["path"].is_object());
}

/// Search-and-replace succeeds, and no-match / multiple-match are reported
/// back to the model as clear errors.
#[tokio::test]
async fn test_edit_tool_search_and_replace_and_errors() {
    let (base_url, recorded) = spawn_mock_llm(Arc::new(|idx, _req| match idx {
        0 => tool_call_chunks(
            "c1",
            "edit",
            json!({ "path": "a.txt", "old_string": "world", "new_string": "boty" }),
        ),
        1 => tool_call_chunks(
            "c2",
            "edit",
            json!({ "path": "a.txt", "old_string": "absent", "new_string": "x" }),
        ),
        2 => tool_call_chunks(
            "c3",
            "edit",
            json!({ "path": "dup.txt", "old_string": "dup", "new_string": "x" }),
        ),
        _ => text_chunks("finished"),
    }))
    .await;

    let tmp = TempDir::new().unwrap();
    let workdir = tmp.path().join("work");
    std::fs::create_dir_all(&workdir).unwrap();
    std::fs::write(workdir.join("a.txt"), "hello world\n").unwrap();
    std::fs::write(workdir.join("dup.txt"), "dup\ndup\n").unwrap();

    let config = RunConfig {
        base_url,
        api_key: Some("k".to_string()),
        mode: Mode::Standard,
        ..RunConfig::default()
    };
    let out = run(&workdir, &tmp.path().join("s"), config).await;
    assert_eq!(out.meta.status, "completed");
    assert_eq!(
        std::fs::read_to_string(workdir.join("a.txt")).unwrap(),
        "hello boty\n"
    );
    assert_eq!(
        std::fs::read_to_string(workdir.join("dup.txt")).unwrap(),
        "dup\ndup\n"
    );

    let reqs = recorded.lock().unwrap();
    let tool_msgs: Vec<String> = reqs[3]["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|m| m["role"] == "tool")
        .map(|m| m["content"].as_str().unwrap().to_string())
        .collect();
    assert!(tool_msgs[0].contains("edit ok"), "{:?}", tool_msgs[0]);
    assert!(tool_msgs[1].contains("not found"), "{:?}", tool_msgs[1]);
    assert!(
        tool_msgs[2].contains("matched 2 times"),
        "{:?}",
        tool_msgs[2]
    );
}

/// Paths that escape the workdir are refused, including via `..` and symlinks.
#[tokio::test]
async fn test_edit_tool_refuses_path_escape() {
    let (base_url, recorded) = spawn_mock_llm(Arc::new(|idx, _req| match idx {
        0 => tool_call_chunks(
            "c1",
            "edit",
            json!({ "path": "../outside.txt", "old_string": "a", "new_string": "b" }),
        ),
        1 => tool_call_chunks(
            "c2",
            "edit",
            json!({ "path": "link/outside.txt", "old_string": "a", "new_string": "b" }),
        ),
        _ => text_chunks("finished"),
    }))
    .await;

    let tmp = TempDir::new().unwrap();
    let workdir = tmp.path().join("work");
    std::fs::create_dir_all(&workdir).unwrap();
    let outside = tmp.path().join("outside.txt");
    std::fs::write(&outside, "a\n").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(tmp.path(), workdir.join("link")).unwrap();

    let config = RunConfig {
        base_url,
        api_key: Some("k".to_string()),
        mode: Mode::Standard,
        ..RunConfig::default()
    };
    run(&workdir, &tmp.path().join("s"), config).await;

    assert_eq!(std::fs::read_to_string(&outside).unwrap(), "a\n");
    let reqs = recorded.lock().unwrap();
    let tool_msgs: Vec<String> = reqs[2]["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|m| m["role"] == "tool")
        .map(|m| m["content"].as_str().unwrap().to_string())
        .collect();
    assert!(
        tool_msgs
            .iter()
            .all(|m| m.contains("escapes the workspace")),
        "{tool_msgs:?}"
    );
}

/// A long in-place edit completes through several small edit-tool calls under
/// a small `max_tokens`, instead of one huge reply.
#[tokio::test]
async fn test_long_in_place_edit_uses_many_small_calls() {
    const LINES: usize = 400;
    const EDITS: usize = 8;

    let (base_url, recorded) = spawn_mock_llm(Arc::new(|idx, _req| {
        if idx < EDITS {
            let n = idx;
            tool_call_chunks(
                &format!("c{n}"),
                "edit",
                json!({
                    "path": "big.txt",
                    "old_string": format!("line-{n:03} old"),
                    "new_string": format!("line-{n:03} new")
                }),
            )
        } else {
            text_chunks("all edits applied")
        }
    }))
    .await;

    let tmp = TempDir::new().unwrap();
    let workdir = tmp.path().join("work");
    std::fs::create_dir_all(&workdir).unwrap();
    let original: String = (0..LINES).map(|i| format!("line-{i:03} old\n")).collect();
    std::fs::write(workdir.join("big.txt"), &original).unwrap();

    let config = RunConfig {
        base_url,
        api_key: Some("k".to_string()),
        mode: Mode::Standard,
        max_tokens: Some(256),
        ..RunConfig::default()
    };
    let out = run(&workdir, &tmp.path().join("s"), config).await;

    assert_eq!(out.meta.status, "completed");
    assert_eq!(out.meta.turns as usize, EDITS + 1);
    assert_eq!(out.final_response, "all edits applied");

    let updated = std::fs::read_to_string(workdir.join("big.txt")).unwrap();
    for i in 0..EDITS {
        assert!(updated.contains(&format!("line-{i:03} new")));
    }
    for i in EDITS..LINES {
        assert!(updated.contains(&format!("line-{i:03} old")));
    }

    // Every request stayed under the small max_tokens ceiling.
    let reqs = recorded.lock().unwrap();
    assert_eq!(reqs.len(), EDITS + 1);
    for req in reqs.iter() {
        assert_eq!(req["max_tokens"].as_u64(), Some(256));
    }
}
