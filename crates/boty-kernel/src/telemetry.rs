//! OpenTelemetry tracing for `boty-kernel`.
//!
//! Spans are exported over OTLP/HTTP to Google Cloud's Telemetry API
//! (`https://telemetry.googleapis.com/v1/traces`). Authentication uses the GCE
//! metadata server (Workload Identity) — no key files are ever read.
//!
//! Everything here is fail-safe: a missing endpoint, an unreachable collector,
//! or a metadata-server timeout must never fail or hang a run.

use std::borrow::Cow;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use futures_util::future::BoxFuture;
use opentelemetry::trace::{Span, SpanKind, Status, TraceContextExt, TraceId, Tracer};
use opentelemetry::{Array, Context, KeyValue, Value};
use opentelemetry_http::{Bytes, HttpClient, HttpError, Request, Response};
use opentelemetry_otlp::{WithExportConfig, WithHttpConfig};
use opentelemetry_sdk::export::trace::{ExportResult, SpanData, SpanExporter};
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

/// Refresh a cached metadata token this long before it actually expires.
const TOKEN_REFRESH_SKEW: Duration = Duration::from_secs(60);
/// How many times a metadata token fetch is retried before giving up.
const TOKEN_FETCH_ATTEMPTS: usize = 3;
/// First backoff between metadata token fetch attempts (doubles each retry).
const TOKEN_FETCH_BACKOFF: Duration = Duration::from_millis(150);
/// ONE shared budget for a whole token fetch/refresh, retries included: the
/// retry loop can never sum to more than this.
const TOKEN_FETCH_DEADLINE: Duration = Duration::from_secs(2);
/// How long a failed token fetch is remembered, so every span export does not
/// hammer the metadata server again.
const TOKEN_FAILURE_COOLDOWN: Duration = Duration::from_secs(20);
/// Fallback lifetime when the metadata server omits `expires_in`.
const DEFAULT_TOKEN_LIFETIME: Duration = Duration::from_secs(300);

// ---------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------

/// `(prefix, allow_dash, min_payload_len)`.
///
/// `min_payload_len` is what keeps normal English words safe: a prefix only
/// counts as a token when it is followed by a long, token-like payload.
const TOKEN_PREFIXES: &[(&str, bool, usize)] = &[
    ("github_pat_", false, 6),
    ("ghp_", false, 6),
    ("gho_", false, 6),
    ("hf_", false, 6),
    ("sk-", true, 8),
    ("secret_", true, 8),
    ("ntn_", true, 6),
];

/// Env vars whose exact values are always redacted, whatever their name.
const SECRET_ENV_NAMES: &[&str] = &[
    "FACTORY_GITHUB_TOKEN",
    "HF_TOKEN",
    "NOTION_TOKEN",
    "GITHUB_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "HF_API_KEY",
    "FACTORY_API_KEY",
    "OPENAI_API_KEY",
];

/// Any env var whose uppercase name contains one of these is treated as secret.
const SECRET_ENV_MARKERS: &[&str] = &["TOKEN", "SECRET", "KEY", "PASSWORD", "AUTH", "CREDENTIAL"];

/// Values shorter than this are ignored so normal words are never redacted.
const MIN_SECRET_ENV_LEN: usize = 6;

/// Snapshot of secret env-var values, longest first (so prefixes never win).
fn secret_env_values() -> Vec<String> {
    let mut values: Vec<String> = std::env::vars()
        .filter(|(name, value)| {
            let upper = name.to_ascii_uppercase();
            let named = SECRET_ENV_NAMES.contains(&upper.as_str());
            let marked = SECRET_ENV_MARKERS.iter().any(|m| upper.contains(m));
            (named || marked) && value.len() >= MIN_SECRET_ENV_LEN
        })
        .map(|(_, value)| value)
        .collect();
    values.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
    values.dedup();
    values
}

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

/// Prefix tokens (`ghp_`, `hf_`, `ntn_`, ...) are distinctive enough that a
/// preceding `-` (e.g. `ticket-ghp_...`) or `_` (e.g. `prefix_hf_...`) must
/// still be redacted. Safety against normal English words comes from the
/// per-prefix minimum payload length rather than from a word boundary.
fn match_prefix_token(bytes: &[u8], i: usize) -> Option<usize> {
    for (prefix, allow_dash, min_payload) in TOKEN_PREFIXES {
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
            if j - (i + p.len()) >= *min_payload {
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

/// Returns `(value_start, value_end, match_end)` for `"secret_key": "value"`,
/// and for double-serialized JSON where the quotes are backslash-escaped:
/// `\"secret_key\": \"value\"`.
fn match_json_secret(bytes: &[u8], i: usize) -> Option<(usize, usize, usize)> {
    // A quote is either a bare `"` or an escaped `\"`.
    let escaped = if bytes[i] == b'"' {
        false
    } else if bytes[i] == b'\\' && bytes.get(i + 1) == Some(&b'"') {
        true
    } else {
        return None;
    };
    let quote_len = if escaped { 2 } else { 1 };

    // Closing quote of the key.
    let key_start = i + quote_len;
    let mut j = key_start;
    let key_end = loop {
        if j >= bytes.len() {
            return None;
        }
        if escaped {
            if bytes[j] == b'\\' && bytes.get(j + 1) == Some(&b'"') {
                let end = j;
                j += 2;
                break end;
            }
            j += 1;
        } else {
            if bytes[j] == b'"' {
                let end = j;
                j += 1;
                break end;
            }
            if bytes[j] == b'\\' {
                j += 1;
            }
            j += 1;
        }
    };
    let key = String::from_utf8_lossy(&bytes[key_start..key_end]).to_ascii_lowercase();
    if !SECRET_KEY_NAMES.contains(&key.as_str()) {
        return None;
    }

    let mut k = j;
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
    if escaped {
        if !(bytes.get(k) == Some(&b'\\') && bytes.get(k + 1) == Some(&b'"')) {
            return None;
        }
    } else if bytes.get(k) != Some(&b'"') {
        return None;
    }

    let value_start = k + quote_len;
    let mut m = value_start;
    loop {
        if m >= bytes.len() {
            return None;
        }
        if escaped {
            if bytes[m] == b'\\' && bytes.get(m + 1) == Some(&b'"') {
                return Some((value_start, m, m + 2));
            }
            if bytes[m] == b'\\' {
                m += 1;
            }
            m += 1;
        } else {
            if bytes[m] == b'"' {
                return Some((value_start, m, m + 1));
            }
            if bytes[m] == b'\\' {
                m += 1;
            }
            m += 1;
        }
    }
}

/// Redact credentials and secret-looking values from `input`.
///
/// Two layers, both applied to every exported string:
/// 1. exact values of secret environment variables (longest first), and
/// 2. token / KV / JSON secret patterns.
pub fn redact_secrets(input: &str) -> String {
    let mut out = input.to_string();
    for secret in secret_env_values() {
        if out.contains(&secret) {
            out = out.replace(&secret, "[REDACTED]");
        }
    }
    redact_patterns(&out)
}

fn redact_patterns(input: &str) -> String {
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

// ---------------------------------------------------------------------------
// Single redaction choke point for exported spans
// ---------------------------------------------------------------------------

fn redact_value(value: &Value) -> Value {
    match value {
        Value::String(s) => Value::String(redact_secrets(s.as_str()).into()),
        Value::Array(Array::String(items)) => Value::Array(Array::String(
            items
                .iter()
                .map(|s| redact_secrets(s.as_str()).into())
                .collect::<Vec<opentelemetry::StringValue>>(),
        )),
        other => other.clone(),
    }
}

fn redact_attributes(attrs: &mut [KeyValue]) {
    for kv in attrs.iter_mut() {
        kv.value = redact_value(&kv.value);
    }
}

fn redact_resource(resource: &Resource) -> Resource {
    let attrs: Vec<KeyValue> = resource
        .iter()
        .map(|(k, v)| KeyValue::new(k.clone(), redact_value(v)))
        .collect();
    match resource.schema_url() {
        Some(url) => Resource::from_schema_url(attrs, url.to_string()),
        None => Resource::new(attrs),
    }
}

/// Redact EVERY string carried by a `SpanData`: span name, every attribute
/// (string and string-array), every event name/attribute, the status
/// description and the instrumentation scope.
///
/// This is the ONE function every exporter must funnel through, so no
/// attribute — present or future — can ever skip redaction.
pub fn redact_span_data(mut span: SpanData) -> SpanData {
    span.name = Cow::Owned(redact_secrets(span.name.as_ref()));
    redact_attributes(&mut span.attributes);
    for event in span.events.events.iter_mut() {
        event.name = Cow::Owned(redact_secrets(event.name.as_ref()));
        redact_attributes(&mut event.attributes);
    }
    for link in span.links.links.iter_mut() {
        redact_attributes(&mut link.attributes);
    }
    if let Status::Error { description } = &span.status {
        span.status = Status::Error {
            description: Cow::Owned(redact_secrets(description.as_ref())),
        };
    }
    let scope = &span.instrumentation_scope;
    let mut builder = opentelemetry::InstrumentationScope::builder(scope.name().to_string());
    if let Some(version) = scope.version() {
        builder = builder.with_version(version.to_string());
    }
    if let Some(url) = scope.schema_url() {
        builder = builder.with_schema_url(url.to_string());
    }
    let scope_attrs: Vec<KeyValue> = scope
        .attributes()
        .map(|kv| KeyValue::new(kv.key.clone(), redact_value(&kv.value)))
        .collect();
    if !scope_attrs.is_empty() {
        builder = builder.with_attributes(scope_attrs);
    }
    span.instrumentation_scope = builder.build();
    span
}

/// Redact a whole export batch through the single choke point.
pub fn redact_span_batch(batch: Vec<SpanData>) -> Vec<SpanData> {
    batch.into_iter().map(redact_span_data).collect()
}

/// Wraps ANY `SpanExporter` so every exported `SpanData` (and the resource)
/// passes through `redact_span_data` before it leaves the process.
#[derive(Debug)]
pub struct RedactingSpanExporter<E: SpanExporter> {
    inner: E,
}

impl<E: SpanExporter> RedactingSpanExporter<E> {
    pub fn new(inner: E) -> Self {
        Self { inner }
    }
}

impl<E: SpanExporter> SpanExporter for RedactingSpanExporter<E> {
    fn export(&mut self, batch: Vec<SpanData>) -> BoxFuture<'static, ExportResult> {
        self.inner.export(redact_span_batch(batch))
    }

    fn shutdown(&mut self) {
        self.inner.shutdown();
    }

    fn force_flush(&mut self) -> BoxFuture<'static, ExportResult> {
        self.inner.force_flush()
    }

    fn set_resource(&mut self, resource: &Resource) {
        self.inner.set_resource(&redact_resource(resource));
    }
}

/// Wraps ANY `SpanExporter` so a failed export (HTTP 403, timeout, connection
/// error, ...) is recorded as a structured run warning instead of vanishing
/// into the SDK's debug log.
#[derive(Debug)]
pub struct WarningRecordingExporter<E: SpanExporter> {
    inner: E,
    warnings: WarningSink,
}

impl<E: SpanExporter> WarningRecordingExporter<E> {
    pub fn new(inner: E, warnings: WarningSink) -> Self {
        Self { inner, warnings }
    }
}

impl<E: SpanExporter> SpanExporter for WarningRecordingExporter<E> {
    fn export(&mut self, batch: Vec<SpanData>) -> BoxFuture<'static, ExportResult> {
        let fut = self.inner.export(batch);
        let warnings = self.warnings.clone();
        Box::pin(async move {
            let result = fut.await;
            if let Err(err) = &result {
                let text = err.to_string();
                // The HTTP client already recorded a precise status warning;
                // only add a generic one when it did not.
                if !text.contains("HTTP ") {
                    warnings.record(format!("OTLP trace export failed: {text}"));
                }
            }
            result
        })
    }

    fn shutdown(&mut self) {
        self.inner.shutdown();
    }

    fn force_flush(&mut self) -> BoxFuture<'static, ExportResult> {
        self.inner.force_flush()
    }

    fn set_resource(&mut self, resource: &Resource) {
        self.inner.set_resource(resource);
    }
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

/// Is tracing enabled by the environment?
///
/// * `BOTY_TRACE_ENABLED` explicitly false (`false`/`0`/`no`/`off`) => OFF,
///   even when a GCP project is present.
/// * `BOTY_TRACE_ENABLED` explicitly true (`true`/`1`/`yes`/`on`) => ON.
/// * `BOTY_TRACE_ENABLED` unset or empty AND `GCP_PROJECT_ID` set and
///   non-empty => ON by default (we are running in GCP).
/// * Otherwise => OFF, so local runs and tests never export.
fn trace_enabled_by_env() -> bool {
    match env_non_empty("BOTY_TRACE_ENABLED") {
        Some(v) => matches!(v.to_ascii_lowercase().as_str(), "true" | "1" | "yes" | "on"),
        None => env_non_empty("GCP_PROJECT_ID").is_some(),
    }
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
    if trace_enabled_by_env() {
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
async fn fetch_access_token_once(url: &str) -> Option<(String, Duration)> {
    let client = reqwest::Client::builder()
        .timeout(NETWORK_TIMEOUT)
        .connect_timeout(NETWORK_TIMEOUT)
        .build()
        .ok()?;
    let fut = async {
        let resp = client
            .get(url)
            .header("Metadata-Flavor", "Google")
            .send()
            .await
            .ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let val: serde_json::Value = resp.json().await.ok()?;
        let token = val
            .get("access_token")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())?
            .to_string();
        let lifetime = val
            .get("expires_in")
            .and_then(|v| v.as_u64())
            .map(Duration::from_secs)
            .unwrap_or(DEFAULT_TOKEN_LIFETIME);
        Some((token, lifetime))
    };
    tokio::time::timeout(NETWORK_TIMEOUT, fut)
        .await
        .ok()
        .flatten()
}

/// Fetch a metadata token from `url`, retrying with a short exponential
/// backoff — all under ONE shared [`TOKEN_FETCH_DEADLINE`] budget, so the
/// retries can never sum to more than 2 seconds.
///
/// A one-shot fetch at startup is what produced the OTLP 403s: the metadata
/// server is briefly unavailable right after pod start, and a token that was
/// never obtained was frozen into the exporter headers for the whole run.
pub async fn fetch_access_token_from(url: &str) -> Option<(String, Duration)> {
    let retry = async {
        let mut backoff = TOKEN_FETCH_BACKOFF;
        for attempt in 0..TOKEN_FETCH_ATTEMPTS {
            if let Some(token) = fetch_access_token_once(url).await {
                return Some(token);
            }
            if attempt + 1 < TOKEN_FETCH_ATTEMPTS {
                tokio::time::sleep(backoff).await;
                backoff *= 2;
            }
        }
        None
    };
    tokio::time::timeout(TOKEN_FETCH_DEADLINE, retry)
        .await
        .ok()
        .flatten()
}

/// Fetch a metadata token from the GCE metadata server under the shared
/// 2-second deadline.
async fn fetch_access_token() -> Option<(String, Duration)> {
    fetch_access_token_from(METADATA_TOKEN_URL).await
}

/// A cached metadata token plus the instant it stops being usable.
#[derive(Debug, Clone)]
struct CachedToken {
    value: String,
    expires_at: Instant,
}

impl CachedToken {
    fn is_usable(&self) -> bool {
        Instant::now() + TOKEN_REFRESH_SKEW < self.expires_at
    }
}

/// Shared, refreshable metadata-token cache.
///
/// A failed fetch is remembered for [`TOKEN_FAILURE_COOLDOWN`] so every span
/// export does not hammer the metadata server again.
#[derive(Debug, Clone)]
pub struct TokenCache {
    inner: Arc<Mutex<Option<CachedToken>>>,
    failure_until: Arc<Mutex<Option<Instant>>>,
    metadata_url: String,
}

impl Default for TokenCache {
    fn default() -> Self {
        Self::new()
    }
}

impl TokenCache {
    /// A cache that fetches tokens from the GCE metadata server.
    pub fn new() -> Self {
        Self::with_metadata_url(METADATA_TOKEN_URL)
    }

    /// A cache that fetches tokens from an explicit metadata URL (tests).
    pub fn with_metadata_url(url: impl Into<String>) -> Self {
        Self {
            inner: Arc::new(Mutex::new(None)),
            failure_until: Arc::new(Mutex::new(None)),
            metadata_url: url.into(),
        }
    }

    /// The currently cached, still-usable token, if any.
    pub fn current(&self) -> Option<String> {
        let guard = self.inner.lock().ok()?;
        guard
            .as_ref()
            .filter(|t| t.is_usable())
            .map(|t| t.value.clone())
    }

    fn store(&self, token: String, lifetime: Duration) {
        if let Ok(mut guard) = self.inner.lock() {
            *guard = Some(CachedToken {
                value: token,
                expires_at: Instant::now() + lifetime,
            });
        }
        if let Ok(mut guard) = self.failure_until.lock() {
            *guard = None;
        }
    }

    /// True while a recent token fetch failure is still cooling down.
    fn in_failure_cooldown(&self) -> bool {
        self.failure_until
            .lock()
            .ok()
            .and_then(|guard| *guard)
            .is_some_and(|until| Instant::now() < until)
    }

    fn record_failure(&self) {
        if let Ok(mut guard) = self.failure_until.lock() {
            *guard = Some(Instant::now() + TOKEN_FAILURE_COOLDOWN);
        }
    }

    /// Return a usable token, refreshing from the metadata server when the
    /// cached one is missing or near expiry. A failed fetch is cached briefly
    /// so repeated exports do not re-hit the metadata endpoint.
    pub async fn get_or_refresh(&self) -> Option<String> {
        if let Some(token) = self.current() {
            return Some(token);
        }
        if self.in_failure_cooldown() {
            return None;
        }
        let Some((token, lifetime)) = fetch_access_token_from(&self.metadata_url).await else {
            self.record_failure();
            return None;
        };
        self.store(token.clone(), lifetime);
        Some(token)
    }
}

/// Structured sink for telemetry export failures (e.g. an OTLP 403).
///
/// Every failure is recorded once, deduplicated, and surfaced to the caller
/// through `Telemetry::export_warnings` instead of being swallowed.
#[derive(Debug, Clone, Default)]
pub struct WarningSink {
    inner: Arc<Mutex<Vec<String>>>,
}

impl WarningSink {
    /// Record a warning, deduplicated against warnings already recorded.
    pub fn record(&self, message: impl Into<String>) {
        let message = message.into();
        if let Ok(mut guard) = self.inner.lock() {
            if !guard.iter().any(|existing| existing == &message) {
                guard.push(message);
            }
        }
    }

    /// All warnings recorded so far, in the order they were first seen.
    pub fn snapshot(&self) -> Vec<String> {
        self.inner
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }
}

/// `HttpClient` that attaches a fresh `authorization: Bearer <token>` to every
/// OTLP request, refreshing the metadata token when it is missing or near
/// expiry.
///
/// It also refuses to send a request that would be a guaranteed 403: when the
/// endpoint is Google Telemetry and no token can be obtained, the request is
/// dropped and a warning is recorded instead of hitting the network.
#[derive(Debug)]
struct TokenRefreshingHttpClient {
    inner: reqwest::Client,
    tokens: TokenCache,
    warnings: WarningSink,
    google_endpoint: bool,
    project: Option<String>,
}

#[async_trait]
impl HttpClient for TokenRefreshingHttpClient {
    async fn send(&self, mut request: Request<Vec<u8>>) -> Result<Response<Bytes>, HttpError> {
        if self.google_endpoint {
            match self.tokens.get_or_refresh().await {
                Some(token) => {
                    let value = http::HeaderValue::from_str(&format!("Bearer {token}"))
                        .map_err(|e| -> HttpError { Box::new(e) })?;
                    request
                        .headers_mut()
                        .insert(http::header::AUTHORIZATION, value);
                    if let Some(project) = &self.project {
                        if let Ok(value) = http::HeaderValue::from_str(project) {
                            request.headers_mut().insert(
                                http::HeaderName::from_static("x-goog-user-project"),
                                value,
                            );
                        }
                    }
                }
                None => {
                    // Never send `x-goog-user-project` without a valid bearer
                    // token: that request is a guaranteed 403.
                    let message = "OTLP export skipped: no GCE metadata access token available \
                         (would be rejected with HTTP 403)"
                        .to_string();
                    self.warnings.record(message.clone());
                    return Err(Box::new(std::io::Error::other(message)));
                }
            }
        }

        let response = self.inner.execute(request.try_into()?).await?;
        let status = response.status();
        let headers = response.headers().clone();
        let body = response.bytes().await?;
        if !status.is_success() {
            self.warnings.record(format!(
                "OTLP trace export failed with HTTP {}",
                status.as_u16()
            ));
        }
        let mut out = Response::builder().status(status).body(body)?;
        *out.headers_mut() = headers;
        Ok(out)
    }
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
    warnings: WarningSink,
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
            warnings: WarningSink::default(),
        }
    }

    /// Build a telemetry handle from an explicit endpoint (`None` => no-op).
    pub async fn with_endpoint(endpoint: Option<String>) -> Self {
        let Some(endpoint) = endpoint else {
            return Self::noop();
        };
        match build_provider(&endpoint).await {
            Some((provider, warnings)) => {
                let tracer = opentelemetry::trace::TracerProvider::tracer(&provider, SERVICE_NAME);
                Self {
                    tracer,
                    provider: Some(provider),
                    warnings,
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
            warnings: WarningSink::default(),
        }
    }

    /// Build a telemetry handle from a provider plus the warning sink its
    /// exporter records failures into (tests).
    pub fn from_provider_with_warnings(provider: TracerProvider, warnings: WarningSink) -> Self {
        let tracer = opentelemetry::trace::TracerProvider::tracer(&provider, SERVICE_NAME);
        Self {
            tracer,
            provider: Some(provider),
            warnings,
        }
    }

    /// Structured warnings recorded by the exporter (e.g. an OTLP HTTP 403).
    ///
    /// Never empty when an export failed: the kernel surfaces these in the
    /// `Done` event and on stderr instead of swallowing them.
    pub fn export_warnings(&self) -> Vec<String> {
        self.warnings.snapshot()
    }

    /// The warning sink this handle records export failures into.
    pub fn warning_sink(&self) -> WarningSink {
        self.warnings.clone()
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

    /// Flush pending spans so export failures are recorded before the run
    /// reports its warnings. Bounded by a short timeout.
    pub async fn flush(&self) {
        let Some(provider) = self.provider.clone() else {
            return;
        };
        let handle = tokio::task::spawn_blocking(move || {
            let _ = provider.force_flush();
        });
        let _ = tokio::time::timeout(SHUTDOWN_TIMEOUT, handle).await;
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

async fn build_provider(endpoint: &str) -> Option<(TracerProvider, WarningSink)> {
    let warnings = WarningSink::default();
    let google_endpoint = is_google_telemetry(endpoint);
    let project = env_non_empty("GCP_PROJECT_ID");

    // Warm the token cache with a retrying fetch, but never freeze the result:
    // the HTTP client below refreshes the token on every export when it is
    // missing or near expiry.
    let tokens = TokenCache::default();
    if google_endpoint {
        if let Some((token, lifetime)) = fetch_access_token().await {
            tokens.store(token, lifetime);
        } else {
            warnings.record(
                "OTLP export disabled: no GCE metadata access token available \
                 (requests would be rejected with HTTP 403)",
            );
        }
    }

    let inner_client = reqwest::Client::builder()
        .timeout(NETWORK_TIMEOUT)
        .connect_timeout(NETWORK_TIMEOUT)
        .build()
        .ok()?;

    let http_client = TokenRefreshingHttpClient {
        inner: inner_client,
        tokens,
        warnings: warnings.clone(),
        google_endpoint,
        project,
    };

    let exporter = opentelemetry_otlp::SpanExporter::builder()
        .with_http()
        .with_http_client(http_client)
        .with_endpoint(endpoint.to_string())
        .with_timeout(NETWORK_TIMEOUT)
        .build()
        .ok()?;
    let exporter =
        WarningRecordingExporter::new(RedactingSpanExporter::new(exporter), warnings.clone());

    let provider = TracerProvider::builder()
        .with_sampler(Sampler::AlwaysOn)
        .with_resource(build_resource())
        .with_batch_exporter(exporter, opentelemetry_sdk::runtime::Tokio)
        .build();
    Some((provider, warnings))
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

    /// Set an attribute on the root span (e.g. `git.head_sha` at finish).
    pub fn set_attribute(&mut self, kv: KeyValue) {
        self.root.set_attribute(kv);
    }

    /// Set `final.status` and end the root span.
    pub fn end(mut self, final_status: &str) {
        self.root
            .set_attribute(KeyValue::new("final.status", final_status.to_string()));
        self.root.end();
    }
}

/// A `boty.turn` span; ends when dropped (or explicitly via `end`).
pub struct TurnSpan {
    span: SdkSpan,
}

impl TurnSpan {
    /// End the turn span explicitly at the end of the turn.
    pub fn end(&mut self) {
        self.span.end();
    }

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

    /// Start a `boty.edit_call` span as a child of this turn.
    pub fn edit_call_span(&self, tracer: &opentelemetry_sdk::trace::Tracer) -> SdkSpan {
        tracer
            .span_builder("boty.edit_call")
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

/// Record a FAILED `boty.model_call` span: model, latency, prompt and an
/// OpenTelemetry error status (the description is redacted by the choke point).
pub fn record_model_call_error(
    span: &mut SdkSpan,
    model: &str,
    latency_ms: u64,
    prompt: &str,
    error: &str,
) {
    span.set_attribute(KeyValue::new("gen_ai.request.model", model.to_string()));
    span.set_attribute(KeyValue::new("boty.latency_ms", latency_ms as i64));
    span.set_attribute(KeyValue::new(
        "boty.prompt",
        redacted_head(prompt, MAX_PROMPT_BYTES),
    ));
    span.set_status(Status::error(error.to_string()));
    span.end();
}

/// Attributes for a `boty.edit_call` span. Values are redacted here and the
/// span is still funnelled through `redact_span_data` on export.
pub fn edit_call_attributes(
    name: &str,
    path: &str,
    bytes_changed: usize,
    outcome: &str,
) -> Vec<KeyValue> {
    vec![
        KeyValue::new("boty.edit.name", redact_secrets(name)),
        KeyValue::new("boty.edit.path", redact_secrets(path)),
        KeyValue::new("boty.edit.bytes_changed", bytes_changed as i64),
        KeyValue::new("boty.edit.outcome", redact_secrets(outcome)),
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
