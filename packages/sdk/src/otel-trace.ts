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

export const DEFAULT_TIMEOUT_MS = 2_000;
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
/**
 * Double-serialized JSON: the quotes around the key and the value are
 * backslash-escaped, e.g. `\"password\": \"hunter2\"`.
 */
const ESCAPED_JSON_SECRET_RE = new RegExp(
  `\\\\"(${SECRET_KEY_NAMES})\\\\"\\s*:\\s*\\\\"((?:[^"\\\\]|\\\\.)*?)\\\\"`,
  'gi',
);
/**
 * Known token prefixes. They are distinctive enough that a preceding `_` or
 * other identifier character (e.g. `prefix_hf_...`) must still be redacted;
 * safety against normal English words comes from the minimum payload length
 * instead of a word boundary.
 */
const PREFIX_TOKEN_RE = /(?:github_pat_|ghp_|gho_|hf_|ntn_)[A-Za-z0-9_-]{6,}/g;
const SECRET_PREFIX_TOKEN_RE = /(?:secret_|sk-)[A-Za-z0-9_-]{8,}/g;
const BEARER_RE = /\bBearer\s+\S+/gi;
const KV_SECRET_RE = new RegExp(
  `\\b(${SECRET_KEY_NAMES})\\s*=\\s*("[^"]*"|'[^']*'|[^\\s,&;'"})]+)`,
  'gi',
);

/** Env vars whose exact values are always redacted, whatever their name. */
const SECRET_ENV_NAMES = [
  'FACTORY_GITHUB_TOKEN',
  'HF_TOKEN',
  'NOTION_TOKEN',
  'GITHUB_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'HF_API_KEY',
  'FACTORY_API_KEY',
  'OPENAI_API_KEY',
];

/** Any env var whose uppercase name contains one of these is treated as secret. */
const SECRET_ENV_MARKERS = ['TOKEN', 'SECRET', 'KEY', 'PASSWORD', 'AUTH', 'CREDENTIAL'];

/** Values shorter than this are ignored so normal words are never redacted. */
const MIN_SECRET_ENV_LEN = 6;

/** Exact secret env-var values, longest first (so prefixes never win). */
function secretEnvValues(env: NodeJS.ProcessEnv): string[] {
  const values: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== 'string' || value.length < MIN_SECRET_ENV_LEN) continue;
    const upper = name.toUpperCase();
    const named = SECRET_ENV_NAMES.includes(upper);
    const marked = SECRET_ENV_MARKERS.some(marker => upper.includes(marker));
    if (named || marked) values.push(value);
  }
  return [...new Set(values)].sort((a, b) => b.length - a.length);
}

/**
 * Redact credentials and secret-looking values from `input`.
 *
 * Two layers, both applied to every exported string:
 * 1. exact values of secret environment variables (longest first), and
 * 2. token / KV / JSON secret patterns.
 */
export function redactSecrets(input: string, env: NodeJS.ProcessEnv = process.env): string {
  let out = input;
  for (const secret of secretEnvValues(env)) {
    if (out.includes(secret)) out = out.split(secret).join('[REDACTED]');
  }
  return out
    .replace(ESCAPED_JSON_SECRET_RE, (_m, key: string) => `\\"${key}\\": \\"[REDACTED]\\"`)
    .replace(JSON_SECRET_RE, (_m, key: string) => `"${key}": "[REDACTED]"`)
    .replace(PREFIX_TOKEN_RE, '[REDACTED]')
    .replace(SECRET_PREFIX_TOKEN_RE, '[REDACTED]')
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

function attr(key: string, value: string, env: NodeJS.ProcessEnv = process.env): OtlpAttribute {
  return { key, value: { stringValue: redactSecrets(value, env) } };
}

/**
 * Final recursive sanitizer over the ENTIRE OTLP JSON payload: every
 * `stringValue` (and every plain string) is passed through `redactSecrets`
 * before `JSON.stringify`, so no attribute — present or future — can skip
 * redaction.
 */
export function sanitizeOtlpPayload<T>(payload: T, env: NodeJS.ProcessEnv = process.env): T {
  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') return redactSecrets(node, env);
    if (Array.isArray(node)) return node.map(walk);
    if (node !== null && typeof node === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
        out[key] = walk(value);
      }
      return out;
    }
    return node;
  };
  return walk(payload) as T;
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
  if (traceEnabledByEnv(env)) return DEFAULT_TELEMETRY_ENDPOINT;
  return undefined;
}

/**
 * Is tracing enabled by the environment?
 *
 * - `BOTY_TRACE_ENABLED` explicitly false (`false`/`0`/`no`/`off`) => OFF,
 *   even when a GCP project is present.
 * - `BOTY_TRACE_ENABLED` explicitly true (`true`/`1`/`yes`/`on`) => ON.
 * - `BOTY_TRACE_ENABLED` unset or empty AND `GCP_PROJECT_ID` set and
 *   non-empty => ON by default (we are running in GCP).
 * - Otherwise => OFF, so local runs and tests never export.
 */
function traceEnabledByEnv(env: NodeJS.ProcessEnv): boolean {
  const raw = (env['BOTY_TRACE_ENABLED'] ?? '').trim().toLowerCase();
  if (raw === 'true' || raw === '1' || raw === 'yes' || raw === 'on') return true;
  if (raw === 'false' || raw === '0' || raw === 'no' || raw === 'off') return false;
  if (raw !== '') return false;
  return (env['GCP_PROJECT_ID'] ?? '').trim() !== '';
}

function resolveProjectId(options: ExportVerifyCheckSpansOptions): string | undefined {
  const explicit = options.projectId?.trim();
  if (explicit) return explicit;
  const env = process.env['GCP_PROJECT_ID']?.trim();
  return env ? env : undefined;
}

/**
 * Fetch a Workload Identity access token from the GCE metadata server,
 * bounded by the SHARED export deadline (never its own separate timeout).
 */
async function fetchMetadataToken(deadline: number, now: () => number): Promise<string | null> {
  const remaining = deadline - now();
  if (remaining <= 0) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), remaining);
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
  env: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> {
  const now = options.now ?? Date.now;
  const projectId = resolveProjectId(options);
  const resourceAttributes: OtlpAttribute[] = [attr('service.name', TRACE_SERVICE_NAME, env)];
  if (projectId) resourceAttributes.push(attr('gcp.project_id', projectId, env));
  if (options.ticketId) resourceAttributes.push(attr('boty.ticket_id', options.ticketId, env));
  if (options.runId) resourceAttributes.push(attr('boty.run_id', options.runId, env));

  const spans = options.checks.map(check => {
    const endMs = check.endTimeMs ?? now();
    const startMs = check.startTimeMs ?? endMs;
    const attributes: OtlpAttribute[] = [
      attr('check.name', check.name, env),
      attr('check.conclusion', check.conclusion, env),
    ];
    if (check.detail !== undefined && check.detail.length > 0) {
      attributes.push(attr('check.detail', trimDetail(check.detail), env));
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

  const payload = {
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
  // Final choke point: nothing leaves this function unredacted.
  return sanitizeOtlpPayload(payload, env);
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
    const now = options.now ?? Date.now;
    // ONE shared deadline across the metadata token fetch AND the OTLP POST,
    // so a hanging metadata server or a hanging collector adds AT MOST
    // `timeoutMs` in total — never 2x.
    const deadline = now() + timeoutMs;
    const fetchFn = options.fetchFn ?? globalThis.fetch;
    if (typeof fetchFn !== 'function') return false;

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (endpoint.includes('telemetry.googleapis.com')) {
      const token = options.tokenProvider
        ? await options.tokenProvider()
        : await fetchMetadataToken(deadline, now);
      if (token) headers['authorization'] = `Bearer ${token}`;
      const projectId = resolveProjectId(options);
      if (projectId) headers['x-goog-user-project'] = projectId;
    }

    const remaining = deadline - now();
    if (remaining <= 0) return false;

    const payload = buildVerifyCheckOtlpPayload(options);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remaining);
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
