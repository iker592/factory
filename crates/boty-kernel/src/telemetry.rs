//! OpenTelemetry tracing for `boty-kernel`.
//!
//! Spans are exported over OTLP/HTTP to Google Cloud's Telemetry API
//! (`https://telemetry.googleapis.com/v1/traces`). Authentication uses the GCE
//! metadata server (Workload Identity) — no key files are ever read.
//!
//! Everything here is fail-safe: a missing endpoint, an unreachable collector,
//! or a metadata-server timeout must never fail or hang a run.

use std::collections::HashMap;
use std::time::Duration;

use opentelemetry::trace::{Span, SpanKind, TraceContextExt, TraceId, Tracer};
use opentelemetry::{Context, KeyValue};
use opentelemetry_otlp::{WithExportConfig, WithHttpConfig};
use opentelemetry_sdk::trace::{Sampler, Span as SdkSpan, TracerProvider};
use opentelemetry_sdk::Resource;

pub const SERVICE_NAME: &str = "boty-kernel";
pub const DEFAULT_TELEMETRY_ENDPOINT: &str = "https://telemetry.googleapis.com/v1/traces";
pub const METADATA_TOKEN_URL: &str =
    "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";

/// Max bytes kept for the model prompt / response span attributes.
pub const MAX_PROMPT_BYTES: usize = 8192;
/// Max bytes kept for tool stdout / stderr tail span attributes.
pub const MAX_TOOL_TAIL_BYTES: usize = 2048;

const NETWORK_TIMEOUT: Duration = Duration::from_secs(2);
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(2);

// ---------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------

const TOKEN_PREFIXES: &[(&str, bool)] = &[
    ("github_pat_", false),
    ("ghp_", false),
    ("gho_", false),
    ("hf_", false),
    ("sk-", true),
];

const SECRET_KEY_NAMES: &[&str] = &[
    "token",
    "api_key",
    "apikey",
    "api-key",
    "secret",
    "password",
    "access_token",
    "client_secret",
    "authorization",
];

fn is_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
}

fn boundary_ok(bytes: &[u8], i: usize) -> bool {
    i == 0 || !is_ident_byte(bytes[i - 1])
}

fn match_prefix_token(bytes: &[u8], i: usize) -> Option<usize> {
    if !boundary_ok(bytes, i) {
        return None;
    }
    for (prefix, allow_dash) in TOKEN_PREFIXES {
        let p = prefix.as_bytes();
        if bytes.len() >= i + p.len() && &bytes[i..i + p.len()] == p {
            let mut j = i + p.len();
            while j < bytes.len()
                && (bytes[j].is_ascii_alphanumeric()
                    || bytes[j] == b'_'
                    || (*allow_dash && bytes[j] == b'-'))
            {
                j += 1;
            }
            if j > i + p.len() {
                return Some(j);
            }
        }
    }
    None
}

fn match_bearer(bytes: &[u8], i: usize) -> Option<usize> {
    if !boundary_ok(bytes, i) {
        return None;
    }
    let kw = b"bearer";
    if bytes.len() < i + kw.len() || !bytes[i..i + kw.len()].eq_ignore_ascii_case(kw) {
        return None;
    }
    let mut j = i + kw.len();
    if j >= bytes.len() || !bytes[j].is_ascii_whitespace() {
        return None;
    }
    while j < bytes.len() && bytes[j].is_ascii_whitespace() {
        j += 1;
    }
    let start = j;
    while j < bytes.len() && !bytes[j].is_ascii_whitespace() {
        j += 1;
    }
    if j > start {
        Some(j)
    } else {
        None
    }
}

/// Returns `(value_start, value_end, match_end)` for `key=value` / `key="value"`.
fn match_kv(bytes: &[u8], i: usize) -> Option<(usize, usize, usize)> {
    if !boundary_ok(bytes, i) {
        return None;
    }
    let mut key_len = 0usize;
    for key in SECRET_KEY_NAMES {
        let k = key.as_bytes();
        if bytes.len() >= i + k.len() && bytes[i..i + k.len()].eq_ignore_ascii_case(k) {
            let after = i + k.len();
            if after < bytes.len() && is_ident_byte(bytes[after]) {
                continue;
            }
            key_len = k.len();
            break;
        }
    }
    if key_len == 0 {
        return None;
    }
    let mut j = i + key_len;
    while j < bytes.len() && (bytes[j] == b' ' || bytes[j] == b'\t') {
        j += 1;
    }
    if j >= bytes.len() || bytes[j] != b'=' {
        return None;
    }
    j += 1;
    while j < bytes.len() && (bytes[j] == b' ' || bytes[j] == b'\t') {
        j += 1;
    }
    if j >= bytes.len() {
        return None;
    }
    if bytes[j] == b'"' || bytes[j] == b'\'' {
        let quote = bytes[j];
        let value_start = j + 1;
        let mut k = value_start;
        while k < bytes.len() && bytes[k] != quote {
            k += 1;
        }
        if k >= bytes.len() || k == value_start {
            return None;
        }
        return Some((value_start, k, k + 1));
    }
    let value_start = j;
    let mut k = j;
    while k < bytes.len()
        && !bytes[k].is_ascii_whitespace()
        && !matches!(bytes[k], b',' | b'&' | b';' | b'"' | b'\'' | b'}' | b')')
    {
        k += 1;
    }
    if k == value_start {
        return None;
    }
    Some((value_start, k, k))
}

/// Returns `(value_start, value_end, match_end)` for `"secret_key": "value"`.
fn match_json_secret(bytes: &[u8], i: usize) -> Option<(usize, usize, usize)> {
    if bytes[i] != b'"' {
        return None;
    }
    let mut j = i + 1;
    while j < bytes.len() && bytes[j] != b'"' {
        j += 1;
    }
    if j >= bytes.len() {
        return None;
    }
    let key = String::from_utf8_lossy(&bytes[i + 1..j]).to_ascii_lowercase();
    if !SECRET_KEY_NAMES.contains(&key.as_str()) {
        return None;
    }
    let mut k = j + 1;
    while k < bytes.len() && bytes[k].is_ascii_whitespace() {
        k += 1;
    }
    if k >= bytes.len() || bytes[k] != b':' {
        return None;
    }
    k += 1;
    while k < bytes.len() && bytes[k].is_ascii_whitespace() {
        k += 1;
    }
    if k >= bytes.len() || bytes[k] != b'"' {
        return None;
    }
    let value_start = k + 1;
    let mut m = value_start;
    while m < bytes.len() && bytes[m] != b'"' {
        if bytes[m] == b'\\' {
            m += 1;
        }
        m += 1;
    }
    if m >= bytes.len() {
        return None;
    }
    Some((value_start, m, m + 1))
}

/// Redact credentials and secret-looking values from `input`.
pub fn redact_secrets(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if let Some((vs, ve, end)) = match_json_secret(bytes, i) {
            out.push_str(&input[i..vs]);
            out.push_str("[REDACTED]");
            out.push_str(&input[ve..end]);
            i = end;
            continue;
        }
        if let Some(end) = match_prefix_token(bytes, i) {
            out.push_str("[REDACTED]");
            i = end;
            continue;
        }
        if let Some(end) = match_bearer(bytes, i) {
            out.push_str("Bearer [REDACTED]");
            i = end;
            continue;
        }
        if let Some((vs, ve, end)) = match_kv(bytes, i) {
            out.push_str(&input[i..vs]);
            out.push_str("[REDACTED]");
            out.push_str(&input[ve..end]);
            i = end;
            continue;
        }
        let ch = input[i..].chars().next().expect("char boundary");
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// Keep at most `max_bytes` from the head of `s`, never splitting a UTF-8 char.
pub fn trim_head_bytes(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    s[..end].to_string()
}

/// Keep at most `max_bytes` from the tail of `s`, never splitting a UTF-8 char.
pub fn trim_tail_bytes(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut start = s.len() - max_bytes;
    while start < s.len() && !s.is_char_boundary(start) {
        start += 1;
    }
    s[start..].to_string()
}

/// Redact then head-trim (used for model prompt / response attributes).
pub fn redacted_head(s: &str, max_bytes: usize) -> String {
    trim_head_bytes(&redact_secrets(s), max_bytes)
}

/// Redact then tail-trim (used for tool stdout / stderr attributes).
pub fn redacted_tail(s: &str, max_bytes: usize) -> String {
    trim_tail_bytes(&redact_secrets(s), max_bytes)
}

// ---------------------------------------------------------------------------
// Trace id resolution
// ---------------------------------------------------------------------------

fn parse_trace_id_hex(s: &str) -> Option<TraceId> {
    if s.len() != 32 || !s.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    let id = TraceId::from_hex(s).ok()?;
    if id == TraceId::INVALID {
        return None;
    }
    Some(id)
}

fn parse_traceparent(s: &str) -> Option<TraceId> {
    let parts: Vec<&str> = s.trim().split('-').collect();
    if parts.len() < 4 {
        return None;
    }
    parse_trace_id_hex(parts[1])
}

fn generate_trace_id() -> TraceId {
    use rand::RngCore;
    let mut bytes = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut bytes);
    if bytes.iter().all(|b| *b == 0) {
        bytes[15] = 1;
    }
    TraceId::from_bytes(bytes)
}

/// Resolve the trace id for this run from `BOTY_TRACE_ID` / `TRACEPARENT`,
/// falling back to a freshly generated 128-bit id.
pub fn resolve_trace_id() -> TraceId {
    if let Ok(v) = std::env::var("BOTY_TRACE_ID") {
        if let Some(id) = parse_trace_id_hex(v.trim()) {
            return id;
        }
    }
    if let Ok(v) = std::env::var("TRACEPARENT") {
        if let Some(id) = parse_traceparent(&v) {
            return id;
        }
    }
    generate_trace_id()
}

/// Read an env var or fall back to `default`.
pub fn env_or(key: &str, default: &str) -> String {
    env_non_empty(key).unwrap_or_else(|| default.to_string())
}

/// Best-effort `git rev-parse HEAD` in `workdir`, or `BOTY_HEAD_SHA`.
pub fn resolve_head_sha(workdir: &std::path::Path) -> String {
    if let Ok(sha) = std::env::var("BOTY_HEAD_SHA") {
        let sha = sha.trim();
        if !sha.is_empty() {
            return sha.to_string();
        }
    }
    std::process::Command::new("git")
        .arg("rev-parse")
        .arg("HEAD")
        .current_dir(workdir)
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "unknown".to_string())
}

// ---------------------------------------------------------------------------
// Endpoint + auth
// ---------------------------------------------------------------------------

/// Read an env var, trimmed, treating empty as unset.
pub fn env_non_empty(key: &str) -> Option<String> {
    std::env::var(key)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// Resolve the OTLP traces endpoint from the environment.
///
/// Returns `None` when tracing is disabled and no explicit OTLP endpoint is
/// configured — in that case the kernel runs with a local no-op tracer.
pub fn resolve_endpoint() -> Option<String> {
    if let Some(v) = env_non_empty("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT") {
        return Some(v);
    }
    if let Some(v) = env_non_empty("OTEL_EXPORTER_OTLP_ENDPOINT") {
        let base = v.trim_end_matches('/');
        if base.ends_with("/v1/traces") {
            return Some(base.to_string());
        }
        return Some(format!("{base}/v1/traces"));
    }
    let enabled = env_non_empty("BOTY_TRACE_ENABLED")
        .map(|v| matches!(v.to_ascii_lowercase().as_str(), "true" | "1" | "yes" | "on"))
        .unwrap_or(false);
    if enabled {
        Some(DEFAULT_TELEMETRY_ENDPOINT.to_string())
    } else {
        None
    }
}

fn is_google_telemetry(endpoint: &str) -> bool {
    endpoint.contains("telemetry.googleapis.com")
}

/// Fetch an OAuth2 access token from the GCE metadata server (Workload
/// Identity). Never reads key files; returns `None` on any failure.
async fn fetch_access_token() -> Option<String> {
    let client = reqwest::Client::builder()
        .timeout(NETWORK_TIMEOUT)
        .connect_timeout(NETWORK_TIMEOUT)
        .build()
        .ok()?;
    let fut = async {
        let resp = client
            .get(METADATA_TOKEN_URL)
            .header("Metadata-Flavor", "Google")
            .send()
            .await
            .ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let val: serde_json::Value = resp.json().await.ok()?;
        val.get("access_token")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
    };
    tokio::time::timeout(NETWORK_TIMEOUT, fut)
        .await
        .ok()
        .flatten()
}

fn build_resource() -> Resource {
    let mut attrs = vec![KeyValue::new("service.name", SERVICE_NAME)];
    if let Some(project) = env_non_empty("GCP_PROJECT_ID") {
        attrs.push(KeyValue::new("gcp.project_id", project));
    }
    Resource::new(attrs)
}

// ---------------------------------------------------------------------------
// Telemetry handle
// ---------------------------------------------------------------------------

/// Owns the tracer provider used for a kernel run.
#[derive(Clone)]
pub struct Telemetry {
    tracer: opentelemetry_sdk::trace::Tracer,
    provider: Option<TracerProvider>,
}

impl std::fmt::Debug for Telemetry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Telemetry")
            .field("exporting", &self.provider.is_some())
            .finish()
    }
}

impl Telemetry {
    /// A local, non-exporting tracer (no network, no background tasks).
    pub fn noop() -> Self {
        let provider = TracerProvider::builder()
            .with_sampler(Sampler::AlwaysOn)
            .with_resource(build_resource())
            .build();
        let tracer = opentelemetry::trace::TracerProvider::tracer(&provider, SERVICE_NAME);
        Self {
            tracer,
            provider: None,
        }
    }

    /// Build a telemetry handle from an explicit endpoint (`None` => no-op).
    pub async fn with_endpoint(endpoint: Option<String>) -> Self {
        let Some(endpoint) = endpoint else {
            return Self::noop();
        };
        match build_provider(&endpoint).await {
            Some(provider) => {
                let tracer = opentelemetry::trace::TracerProvider::tracer(&provider, SERVICE_NAME);
                Self {
                    tracer,
                    provider: Some(provider),
                }
            }
            None => Self::noop(),
        }
    }

    /// Build a telemetry handle from the process environment.
    pub async fn from_env() -> Self {
        Self::with_endpoint(resolve_endpoint()).await
    }

    /// Build a telemetry handle from an already-configured provider (tests).
    pub fn from_provider(provider: TracerProvider) -> Self {
        let tracer = opentelemetry::trace::TracerProvider::tracer(&provider, SERVICE_NAME);
        Self {
            tracer,
            provider: Some(provider),
        }
    }

    pub fn tracer(&self) -> &opentelemetry_sdk::trace::Tracer {
        &self.tracer
    }

    pub fn is_exporting(&self) -> bool {
        self.provider.is_some()
    }

    /// The underlying SDK provider, when this handle is exporting.
    pub fn provider(&self) -> Option<TracerProvider> {
        self.provider.clone()
    }

    /// Install this handle's provider as the process-global tracer provider so
    /// `tracing-opentelemetry` and `record_verify_check_span` can use it.
    pub fn install_global(&self) {
        if let Some(provider) = self.provider.clone() {
            let _ = opentelemetry::global::set_tracer_provider(provider);
        }
    }

    /// Flush and shut down the exporter, bounded by a short timeout so a
    /// wedged collector can never hang the process.
    pub async fn shutdown(&self) {
        let Some(provider) = self.provider.clone() else {
            return;
        };
        let handle = tokio::task::spawn_blocking(move || {
            let _ = provider.shutdown();
        });
        let _ = tokio::time::timeout(SHUTDOWN_TIMEOUT, handle).await;
    }
}

async fn build_provider(endpoint: &str) -> Option<TracerProvider> {
    let mut headers: HashMap<String, String> = HashMap::new();
    if is_google_telemetry(endpoint) {
        if let Some(token) = fetch_access_token().await {
            headers.insert("authorization".to_string(), format!("Bearer {token}"));
        }
        if let Some(project) = env_non_empty("GCP_PROJECT_ID") {
            headers.insert("x-goog-user-project".to_string(), project);
        }
    }

    let http_client = reqwest::Client::builder()
        .timeout(NETWORK_TIMEOUT)
        .connect_timeout(NETWORK_TIMEOUT)
        .build()
        .ok()?;

    let mut builder = opentelemetry_otlp::SpanExporter::builder()
        .with_http()
        .with_http_client(http_client)
        .with_endpoint(endpoint.to_string())
        .with_timeout(NETWORK_TIMEOUT);
    if !headers.is_empty() {
        builder = builder.with_headers(headers);
    }
    let exporter = builder.build().ok()?;

    let provider = TracerProvider::builder()
        .with_sampler(Sampler::AlwaysOn)
        .with_resource(build_resource())
        .with_batch_exporter(exporter, opentelemetry_sdk::runtime::Tokio)
        .build();
    Some(provider)
}

// ---------------------------------------------------------------------------
// Span helpers
// ---------------------------------------------------------------------------

fn child_cx(parent: &SdkSpan) -> Context {
    Context::new().with_remote_span_context(parent.span_context().clone())
}

/// Root span for a single ticket run plus helpers to create child spans.
pub struct RunTrace {
    telemetry: Telemetry,
    root: SdkSpan,
    trace_id: TraceId,
}

impl RunTrace {
    /// Start the `boty.ticket_run` root span for `trace_id`.
    pub fn start(telemetry: Telemetry, trace_id: TraceId, attrs: Vec<KeyValue>) -> Self {
        let tracer = telemetry.tracer();
        let root = tracer
            .span_builder("boty.ticket_run")
            .with_trace_id(trace_id)
            .with_kind(SpanKind::Internal)
            .with_attributes(attrs)
            .start_with_context(tracer, &Context::new());
        Self {
            telemetry,
            root,
            trace_id,
        }
    }

    pub fn trace_id(&self) -> TraceId {
        self.trace_id
    }

    pub fn trace_id_hex(&self) -> String {
        format!("{:032x}", self.trace_id)
    }

    pub fn telemetry(&self) -> &Telemetry {
        &self.telemetry
    }

    /// Start a `boty.turn` span as a child of the root span.
    pub fn turn_span(&self, turn: u32) -> TurnSpan {
        let tracer = self.telemetry.tracer();
        let span = tracer
            .span_builder("boty.turn")
            .with_kind(SpanKind::Internal)
            .with_attributes(vec![KeyValue::new("turn.number", turn as i64)])
            .start_with_context(tracer, &child_cx(&self.root));
        TurnSpan { span }
    }

    /// Record a `boty.verify_check` span as a child of the root span.
    pub fn record_verify_check_span(&self, name: &str, conclusion: &str) {
        let tracer = self.telemetry.tracer();
        let mut span = tracer
            .span_builder("boty.verify_check")
            .with_kind(SpanKind::Internal)
            .with_attributes(vec![
                KeyValue::new("check.name", name.to_string()),
                KeyValue::new("check.conclusion", conclusion.to_string()),
            ])
            .start_with_context(tracer, &child_cx(&self.root));
        span.end();
    }

    /// Set `final.status` and end the root span.
    pub fn end(mut self, final_status: &str) {
        self.root
            .set_attribute(KeyValue::new("final.status", final_status.to_string()));
        self.root.end();
    }
}

/// A `boty.turn` span; ends when dropped.
pub struct TurnSpan {
    span: SdkSpan,
}

impl TurnSpan {
    /// Start a `boty.model_call` span as a child of this turn.
    pub fn model_call_span(&self, tracer: &opentelemetry_sdk::trace::Tracer) -> SdkSpan {
        tracer
            .span_builder("boty.model_call")
            .with_kind(SpanKind::Client)
            .start_with_context(tracer, &child_cx(&self.span))
    }

    /// Start a `boty.tool_call` span as a child of this turn.
    pub fn tool_call_span(&self, tracer: &opentelemetry_sdk::trace::Tracer) -> SdkSpan {
        tracer
            .span_builder("boty.tool_call")
            .with_kind(SpanKind::Internal)
            .start_with_context(tracer, &child_cx(&self.span))
    }
}

/// Record a `boty.verify_check` span on the global tracer provider.
pub fn record_verify_check_span(name: &str, conclusion: &str) {
    let tracer = opentelemetry::global::tracer(SERVICE_NAME);
    let mut span = tracer
        .span_builder("boty.verify_check")
        .with_kind(SpanKind::Internal)
        .with_attributes(vec![
            KeyValue::new("check.name", name.to_string()),
            KeyValue::new("check.conclusion", conclusion.to_string()),
        ])
        .start(&tracer);
    span.end();
}

/// Attributes for the `boty.model_call` span.
#[allow(clippy::too_many_arguments)]
pub fn model_call_attributes(
    model: &str,
    input_tokens: u64,
    output_tokens: u64,
    cached_tokens: u64,
    cost_usd: f64,
    latency_ms: u64,
    finish_reason: Option<&str>,
    prompt: &str,
    response: &str,
) -> Vec<KeyValue> {
    vec![
        KeyValue::new("gen_ai.request.model", model.to_string()),
        KeyValue::new("gen_ai.usage.input_tokens", input_tokens as i64),
        KeyValue::new("gen_ai.usage.output_tokens", output_tokens as i64),
        KeyValue::new("gen_ai.usage.cached_tokens", cached_tokens as i64),
        KeyValue::new("boty.cost_usd", cost_usd),
        KeyValue::new("boty.latency_ms", latency_ms as i64),
        KeyValue::new(
            "gen_ai.response.finish_reason",
            finish_reason.unwrap_or("unknown").to_string(),
        ),
        KeyValue::new("boty.prompt", redacted_head(prompt, MAX_PROMPT_BYTES)),
        KeyValue::new("boty.response", redacted_head(response, MAX_PROMPT_BYTES)),
    ]
}

/// Attributes for the `boty.tool_call` span.
pub fn tool_call_attributes(
    command: &str,
    exit_code: Option<i32>,
    duration_ms: u64,
    stdout: &str,
    stderr: &str,
) -> Vec<KeyValue> {
    vec![
        KeyValue::new("boty.command", redact_secrets(command)),
        KeyValue::new("boty.exit_code", exit_code.unwrap_or(-1) as i64),
        KeyValue::new("boty.duration_ms", duration_ms as i64),
        KeyValue::new(
            "boty.stdout_tail",
            redacted_tail(stdout, MAX_TOOL_TAIL_BYTES),
        ),
        KeyValue::new(
            "boty.stderr_tail",
            redacted_tail(stderr, MAX_TOOL_TAIL_BYTES),
        ),
    ]
}
