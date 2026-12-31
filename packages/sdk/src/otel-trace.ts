/**
 * Zero-dependency, fail-safe OTLP/JSON span exporter for verify / CI checks.
 *
 * Mirrors `crates/boty-kernel/src/telemetry.rs`: spans are POSTed to Google
 * Cloud's Telemetry API (`https://telemetry.googleapis.com/v1/traces`) using a
 * GCE metadata-server Workload Identity token (never a key file). Everything
 * here is fail-safe — a missing endpoint, an unreachable collector, or a
 * metadata-server timeout must never throw, fail, or hang a ticket run.
 */

export const TRACE_SERVICE_NAME = 'boty-kernel';
export const DEFAULT_TELEMETRY_ENDPOINT = 'https://telemetry.googleapis.com/v1/traces';
export const METADATA_TOKEN_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';

const DEFAULT_TIMEOUT_MS = 2_000;
const TOKEN_TIMEOUT_MS = 1_500;
const MAX_DETAIL_BYTES = 2_048;

const TRACE_ID_RE = /^[0-9a-f]{32}$/;

// ---------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------

const SECRET_KEY_NAMES =
  'token|api_key|apikey|api-key|secret|password|access_token|client_secret|authorization';

const JSON_SECRET_RE = new RegExp(
  `"(${SECRET_KEY_NAMES})"\\s*:\\s*"([^"]*)"`,
  'gi',
);
const PREFIX_TOKEN_RE = /\b(?:github_pat_|ghp_|gho_|hf_)[A-Za-z0-9_]+/g;
const SK_TOKEN_RE = /\bsk-[A-Za-z0-9_-]+/g;
const BEARER_RE = /\bBearer\s+\S+/gi;
const KV_SECRET_RE = new RegExp(
  `\\b(${SECRET_KEY_NAMES})\\s*=\\s*("[^"]*"|'[^']*'|[^\\s,&;'"})]+)`,
  'gi',
);

/** Redact credentials and secret-looking values from `input`. */
export function redactSecrets(input: string): string {
  return input
    .replace(JSON_SECRET_RE, (_m, key: string) => `"${key}": "[REDACTED]"`)
    .replace(PREFIX_TOKEN_RE, '[REDACTED]')
    .replace(SK_TOKEN_RE, '[REDACTED]')
    .replace(BEARER_RE, 'Bearer [REDACTED]')
    .replace(KV_SECRET_RE, (_m, key: string) => `${key}=[REDACTED]`);
}

function trimDetail(input: string): string {
  const redacted = redactSecrets(input);
  if (redacted.length <= MAX_DETAIL_BYTES) return redacted;
  return redacted.slice(redacted.length - MAX_DETAIL_BYTES);
}

// ---------------------------------------------------------------------------
// Trace ids
// ---------------------------------------------------------------------------

/** True when `value` is a valid 32-char lowercase hex trace id. */
export function isValidTraceId(value: string): boolean {
  return TRACE_ID_RE.test(value);
}

// ---------------------------------------------------------------------------
// OTLP payload
// ---------------------------------------------------------------------------

export interface VerifyCheckSpanInput {
  /** Check name, e.g. `npm run typecheck` or `test-rust`. */
  name: string;
  /** Check conclusion, e.g. `passed` / `failed` / `success`. */
  conclusion: string;
  /** Optional command output / detail (redacted before export). */
  detail?: string;
  startTimeMs?: number;
  endTimeMs?: number;
}

export interface ExportVerifyCheckSpansOptions {
  /** 32-char lowercase hex trace id shared with the ticket run. */
  traceId: string;
  checks: VerifyCheckSpanInput[];
  ticketId?: string;
  runId?: string;
  projectId?: string;
  /** Override the OTLP endpoint (defaults to env / Google Telemetry API). */
  endpoint?: string;
  fetchFn?: typeof fetch;
  /** Injectable metadata-server token provider (tests). */
  tokenProvider?: () => Promise<string | null>;
  timeoutMs?: number;
  now?: () => number;
}

interface OtlpAttribute {
  key: string;
  value: { stringValue: string };
}

function attr(key: string, value: string): OtlpAttribute {
  return { key, value: { stringValue: value } };
}

function randomSpanId(): string {
  // 8 random bytes => 16 lowercase hex chars (OTLP span id).
  let out = '';
  for (let i = 0; i < 16; i += 1) {
    out += Math.floor(Math.random() * 16).toString(16);
  }
  return out;
}

function resolveEndpoint(options: ExportVerifyCheckSpansOptions): string | undefined {
  const explicit = options.endpoint?.trim();
  if (explicit) return explicit;
  const env = process.env;
  const traces = env['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT']?.trim();
  if (traces) return traces;
  const base = env['OTEL_EXPORTER_OTLP_ENDPOINT']?.trim();
  if (base) {
    const trimmed = base.replace(/\/+$/, '');
    return trimmed.endsWith('/v1/traces') ? trimmed : `${trimmed}/v1/traces`;
  }
  const enabled = (env['BOTY_TRACE_ENABLED'] ?? '').trim().toLowerCase();
  if (enabled === 'true' || enabled === '1' || enabled === 'yes' || enabled === 'on') {
    return DEFAULT_TELEMETRY_ENDPOINT;
  }
  return undefined;
}

function resolveProjectId(options: ExportVerifyCheckSpansOptions): string | undefined {
  const explicit = options.projectId?.trim();
  if (explicit) return explicit;
  const env = process.env['GCP_PROJECT_ID']?.trim();
  return env ? env : undefined;
}

async function fetchMetadataToken(timeoutMs: number): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(METADATA_TOKEN_URL, {
      method: 'GET',
      headers: { 'Metadata-Flavor': 'Google' },
      signal: controller.signal,
    });
    if (!resp.ok) return null;
    const payload = (await resp.json()) as { access_token?: unknown };
    return typeof payload.access_token === 'string' ? payload.access_token : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Build the OTLP/JSON payload for a batch of verify-check spans. */
export function buildVerifyCheckOtlpPayload(
  options: ExportVerifyCheckSpansOptions,
): Record<string, unknown> {
  const now = options.now ?? Date.now;
  const projectId = resolveProjectId(options);
  const resourceAttributes: OtlpAttribute[] = [attr('service.name', TRACE_SERVICE_NAME)];
  if (projectId) resourceAttributes.push(attr('gcp.project_id', projectId));
  if (options.ticketId) resourceAttributes.push(attr('boty.ticket_id', options.ticketId));
  if (options.runId) resourceAttributes.push(attr('boty.run_id', options.runId));

  const spans = options.checks.map(check => {
    const endMs = check.endTimeMs ?? now();
    const startMs = check.startTimeMs ?? endMs;
    const attributes: OtlpAttribute[] = [
      attr('check.name', check.name),
      attr('check.conclusion', check.conclusion),
    ];
    if (check.detail !== undefined && check.detail.length > 0) {
      attributes.push(attr('check.detail', trimDetail(check.detail)));
    }
    return {
      traceId: options.traceId,
      spanId: randomSpanId(),
      name: 'boty.verify_check',
      kind: 1,
      startTimeUnixNano: `${Math.max(0, Math.round(startMs))}000000`,
      endTimeUnixNano: `${Math.max(0, Math.round(endMs))}000000`,
      attributes,
      status: { code: check.conclusion === 'passed' || check.conclusion === 'success' ? 1 : 2 },
    };
  });

  return {
    resourceSpans: [
      {
        resource: { attributes: resourceAttributes },
        scopeSpans: [
          {
            scope: { name: TRACE_SERVICE_NAME, version: '0.1.0' },
            spans,
          },
        ],
      },
    ],
  };
}

/**
 * Export one `boty.verify_check` span per local verify command or GitHub CI
 * check under the ticket's `traceId`.
 *
 * Fail-safe: returns `false` (never throws, never hangs) when the trace id is
 * invalid, no endpoint is configured, or the collector is unreachable.
 */
export async function exportVerifyCheckSpans(
  options: ExportVerifyCheckSpansOptions,
): Promise<boolean> {
  try {
    if (!isValidTraceId(options.traceId)) return false;
    if (options.checks.length === 0) return false;
    const endpoint = resolveEndpoint(options);
    if (!endpoint) return false;

    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const fetchFn = options.fetchFn ?? globalThis.fetch;
    if (typeof fetchFn !== 'function') return false;

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (endpoint.includes('telemetry.googleapis.com')) {
      const token = options.tokenProvider
        ? await options.tokenProvider()
        : await fetchMetadataToken(Math.min(timeoutMs, TOKEN_TIMEOUT_MS));
      if (token) headers['authorization'] = `Bearer ${token}`;
      const projectId = resolveProjectId(options);
      if (projectId) headers['x-goog-user-project'] = projectId;
    }

    const payload = buildVerifyCheckOtlpPayload(options);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetchFn(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      return resp.ok;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return false;
  }
}
