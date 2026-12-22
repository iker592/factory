use std::collections::HashMap;
use std::convert::Infallible;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use async_stream::stream;
use axum::extract::ws::{Message as WsMessage, WebSocket, WebSocketUpgrade};
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::sse::{Event as SseEvent, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::StreamExt;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use tokio::sync::{broadcast, Mutex, RwLock};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::config::RunConfig;
use crate::events::KernelEvent;
use crate::kernel::Kernel;

pub const DEFAULT_TICKET_TTL_SECS: u64 = 300;

#[derive(Clone)]
pub struct ServerState {
    sessions_root: PathBuf,
    default_ticket_ttl_secs: u64,
    sessions: Arc<RwLock<HashMap<String, Arc<SessionEntry>>>>,
    tickets: Arc<RwLock<HashMap<String, StreamTicket>>>,
}

#[derive(Debug, Clone)]
struct StreamTicket {
    session_id: String,
    path: String,
    expires_at_ms: u64,
}

struct SessionEntry {
    id: String,
    session_dir: PathBuf,
    workdir: PathBuf,
    config: RunConfig,
    tx: broadcast::Sender<KernelEvent>,
    history: Mutex<Vec<KernelEvent>>,
    active_cancel: Mutex<Option<CancellationToken>>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct CreateSessionRequest {
    #[serde(default)]
    pub workdir: Option<PathBuf>,
    #[serde(default)]
    pub session_dir: Option<PathBuf>,
    #[serde(default)]
    pub config: Option<RunConfig>,
    #[serde(default)]
    pub ticket_ttl_secs: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateSessionResponse {
    pub session_id: String,
    pub ticket: String,
    pub stream_url: String,
    pub expires_at_ms: u64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SubmitMessageRequest {
    #[serde(alias = "message")]
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ActionResponse {
    pub status: String,
    pub session_id: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct StreamQuery {
    pub ticket: Option<String>,
}

impl ServerState {
    pub fn new(sessions_root: PathBuf, default_ticket_ttl_secs: u64) -> Self {
        Self {
            sessions_root,
            default_ticket_ttl_secs,
            sessions: Arc::new(RwLock::new(HashMap::new())),
            tickets: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    /// Mint an explicit ticket (useful for testing expired or custom-TTL tickets).
    pub async fn mint_ticket_with_ttl_ms(&self, session_id: &str, ttl_ms: i64) -> (String, u64) {
        let now = now_epoch_ms();
        let expires_at_ms = if ttl_ms < 0 {
            now.saturating_sub(ttl_ms.unsigned_abs())
        } else {
            now.saturating_add(ttl_ms as u64)
        };
        let mut raw = [0u8; 32];
        rand::thread_rng().fill_bytes(&mut raw);
        let token = hex::encode(raw);
        let path = format!("/api/sessions/{session_id}/stream");
        self.tickets.write().await.insert(
            token.clone(),
            StreamTicket {
                session_id: session_id.to_string(),
                path,
                expires_at_ms,
            },
        );
        (token, expires_at_ms)
    }
}

pub fn resolve_bind_addr(
    bind: Option<SocketAddr>,
    port_env: Option<&str>,
) -> Result<SocketAddr, String> {
    if let Some(addr) = bind {
        return Ok(addr);
    }
    if let Some(raw_port) = port_env.map(str::trim).filter(|s| !s.is_empty()) {
        let port = raw_port
            .parse::<u16>()
            .map_err(|e| format!("invalid PORT '{raw_port}': {e}"))?;
        return Ok(SocketAddr::from(([0, 0, 0, 0], port)));
    }
    Ok(SocketAddr::from(([127, 0, 0, 1], 8080)))
}

async fn healthz() -> (StatusCode, &'static str) {
    (StatusCode::OK, "ok")
}

pub fn build_router(state: ServerState) -> Router {
    Router::new()
        .route("/healthz", get(healthz))
        .route("/api/sessions", post(create_session))
        .route("/api/sessions/:id/messages", post(submit_message))
        .route("/api/sessions/:id/cancel", post(cancel_session))
        .route("/api/sessions/:id/stream", get(stream_session))
        .with_state(state)
}

pub async fn serve(
    bind_addr: SocketAddr,
    sessions_root: PathBuf,
    ticket_ttl_secs: u64,
) -> std::io::Result<()> {
    std::fs::create_dir_all(&sessions_root)?;
    let state = ServerState::new(sessions_root, ticket_ttl_secs);
    let app = build_router(state);
    let listener = tokio::net::TcpListener::bind(bind_addr).await?;
    tracing::info!("boty-kernel listening on {}", listener.local_addr()?);
    axum::serve(listener, app).await
}

async fn create_session(
    State(state): State<ServerState>,
    body: Option<Json<CreateSessionRequest>>,
) -> Result<(StatusCode, Json<CreateSessionResponse>), (StatusCode, String)> {
    let req = body.map(|b| b.0).unwrap_or_default();
    let session_id = Uuid::new_v4().to_string();
    let session_dir = req
        .session_dir
        .unwrap_or_else(|| state.sessions_root.join(&session_id));
    let workdir = req
        .workdir
        .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
    let config = req.config.unwrap_or_default();

    std::fs::create_dir_all(&session_dir).map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("failed to create session dir: {e}"),
        )
    })?;

    let (tx, _rx) = broadcast::channel(1024);
    let entry = Arc::new(SessionEntry {
        id: session_id.clone(),
        session_dir,
        workdir,
        config,
        tx,
        history: Mutex::new(Vec::new()),
        active_cancel: Mutex::new(None),
    });

    state
        .sessions
        .write()
        .await
        .insert(session_id.clone(), entry);

    let ttl_secs = req.ticket_ttl_secs.unwrap_or(state.default_ticket_ttl_secs);
    let (ticket, expires_at_ms) = state
        .mint_ticket_with_ttl_ms(&session_id, (ttl_secs as i64).saturating_mul(1000))
        .await;

    let stream_url = format!("/api/sessions/{session_id}/stream?ticket={ticket}");

    Ok((
        StatusCode::CREATED,
        Json(CreateSessionResponse {
            session_id,
            ticket,
            stream_url,
            expires_at_ms,
        }),
    ))
}

async fn submit_message(
    State(state): State<ServerState>,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<SubmitMessageRequest>,
) -> Result<(StatusCode, Json<ActionResponse>), (StatusCode, String)> {
    let entry = state
        .sessions
        .read()
        .await
        .get(&id)
        .cloned()
        .ok_or_else(|| (StatusCode::NOT_FOUND, format!("session '{id}' not found")))?;

    let cancel_token = {
        let mut guard = entry.active_cancel.lock().await;
        if guard.is_some() {
            return Err((
                StatusCode::CONFLICT,
                format!("session '{id}' already has an active turn"),
            ));
        }
        let token = CancellationToken::new();
        *guard = Some(token.clone());
        token
    };

    let entry_bg = Arc::clone(&entry);
    let content = req.content;
    tokio::spawn(async move {
        let kernel = Kernel::new();
        let entry_for_cb = Arc::clone(&entry_bg);
        let res = kernel
            .run_task(
                entry_bg.id.clone(),
                &entry_bg.session_dir,
                &entry_bg.workdir,
                &entry_bg.config,
                &content,
                cancel_token,
                move |event| {
                    let entry_inner = Arc::clone(&entry_for_cb);
                    // Record in history synchronously via try_lock or spawn?
                    // Use blocking-safe std or async? `tokio::sync::Mutex` has `blocking_lock`
                    // only off-runtime, so spawn or send directly + record.
                    // Better: push to broadcast immediately and record in history via try_lock
                    // or tokio::spawn. Wait: to preserve strict ordering, send on tx immediately!
                    let _ = entry_inner.tx.send(event.clone());
                    tokio::spawn(async move {
                        entry_inner.history.lock().await.push(event);
                    });
                },
            )
            .await;

        if let Err(err) = res {
            tracing::warn!(session_id = %entry_bg.id, "kernel turn failed: {err}");
        }

        let mut guard = entry_bg.active_cancel.lock().await;
        *guard = None;
    });

    Ok((
        StatusCode::ACCEPTED,
        Json(ActionResponse {
            status: "started".to_string(),
            session_id: id,
        }),
    ))
}

async fn cancel_session(
    State(state): State<ServerState>,
    AxumPath(id): AxumPath<String>,
) -> Result<(StatusCode, Json<ActionResponse>), (StatusCode, String)> {
    let entry = state
        .sessions
        .read()
        .await
        .get(&id)
        .cloned()
        .ok_or_else(|| (StatusCode::NOT_FOUND, format!("session '{id}' not found")))?;

    let status = {
        let guard = entry.active_cancel.lock().await;
        if let Some(token) = guard.as_ref() {
            token.cancel();
            "cancelled"
        } else {
            "idle"
        }
    };

    Ok((
        StatusCode::OK,
        Json(ActionResponse {
            status: status.to_string(),
            session_id: id,
        }),
    ))
}

async fn stream_session(
    State(state): State<ServerState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<StreamQuery>,
    headers: HeaderMap,
    ws: Option<WebSocketUpgrade>,
) -> Result<Response, (StatusCode, String)> {
    let ticket_token = extract_ticket(&query, &headers).ok_or_else(|| {
        (
            StatusCode::UNAUTHORIZED,
            "missing stream ticket".to_string(),
        )
    })?;

    let expected_path = format!("/api/sessions/{id}/stream");
    validate_ticket(&state, &ticket_token, &id, &expected_path).await?;

    let entry = state
        .sessions
        .read()
        .await
        .get(&id)
        .cloned()
        .ok_or_else(|| (StatusCode::NOT_FOUND, format!("session '{id}' not found")))?;

    if let Some(ws_upgrade) = ws {
        return Ok(ws_upgrade
            .on_upgrade(move |socket| handle_ws_stream(socket, entry))
            .into_response());
    }

    let mut rx = entry.tx.subscribe();
    let initial_history = entry.history.lock().await.clone();

    let sse_stream = stream! {
        for ev in initial_history {
            if let Ok(json) = serde_json::to_string(&ev) {
                yield Ok::<SseEvent, Infallible>(SseEvent::default().event(ev.event_name()).data(json));
            }
        }
        loop {
            match rx.recv().await {
                Ok(ev) => {
                    if let Ok(json) = serde_json::to_string(&ev) {
                        yield Ok::<SseEvent, Infallible>(SseEvent::default().event(ev.event_name()).data(json));
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    };

    Ok(Sse::new(sse_stream)
        .keep_alive(KeepAlive::new().interval(Duration::from_secs(15)))
        .into_response())
}

async fn handle_ws_stream(mut socket: WebSocket, entry: Arc<SessionEntry>) {
    let mut rx = entry.tx.subscribe();
    let initial_history = entry.history.lock().await.clone();

    for ev in initial_history {
        if let Ok(json) = serde_json::to_string(&ev) {
            if socket.send(WsMessage::Text(json)).await.is_err() {
                return;
            }
        }
    }

    loop {
        tokio::select! {
            recv = rx.recv() => {
                match recv {
                    Ok(ev) => {
                        if let Ok(json) = serde_json::to_string(&ev) {
                            if socket.send(WsMessage::Text(json)).await.is_err() {
                                break;
                            }
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
            incoming = socket.next() => {
                match incoming {
                    Some(Ok(WsMessage::Close(_))) | None => break,
                    Some(Ok(WsMessage::Ping(payload))) => {
                        let _ = socket.send(WsMessage::Pong(payload)).await;
                    }
                    _ => {}
                }
            }
        }
    }
}

fn extract_ticket(query: &StreamQuery, headers: &HeaderMap) -> Option<String> {
    if let Some(t) = &query.ticket {
        if !t.trim().is_empty() {
            return Some(t.clone());
        }
    }
    headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

async fn validate_ticket(
    state: &ServerState,
    token: &str,
    session_id: &str,
    expected_path: &str,
) -> Result<(), (StatusCode, String)> {
    let ticket = state
        .tickets
        .read()
        .await
        .get(token)
        .cloned()
        .ok_or_else(|| {
            (
                StatusCode::UNAUTHORIZED,
                "invalid stream ticket".to_string(),
            )
        })?;

    if now_epoch_ms() > ticket.expires_at_ms {
        return Err((
            StatusCode::UNAUTHORIZED,
            "stream ticket expired".to_string(),
        ));
    }

    if ticket.session_id != session_id || ticket.path != expected_path {
        return Err((
            StatusCode::FORBIDDEN,
            "stream ticket is not valid for this session/path".to_string(),
        ));
    }

    Ok(())
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}
