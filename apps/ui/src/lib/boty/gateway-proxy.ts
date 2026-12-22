import type { CreateSessionResponse, ProxyErrorCode, ProxyErrorPayload } from './types';

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface GatewayProxyDeps {
  env?: Record<string, string | undefined>;
  fetchImpl?: FetchLike;
  metadataTimeoutMs?: number;
}

export type GatewayUrlResult =
  | { ok: true; url: string }
  | { ok: false; status: number; payload: ProxyErrorPayload };

export type GatewayTokenResult =
  | { ok: true; token: string; source: 'env' | 'metadata' }
  | { ok: false; status: number; payload: ProxyErrorPayload };

const METADATA_IDENTITY_BASE =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity';

const DEFAULT_METADATA_TIMEOUT_MS = 5_000;
const DEFAULT_TICKET_TTL_SECS = 3_600;
const MIN_TICKET_TTL_SECS = 60;
const MAX_TICKET_TTL_SECS = 3_600;

export function sanitizeCreateSessionBody(
  body: Record<string, unknown> | undefined,
): { ticket_ttl_secs: number } {
  const rawTtl = body?.ticket_ttl_secs;
  if (typeof rawTtl === 'number' && Number.isFinite(rawTtl)) {
    const rounded = Math.floor(rawTtl);
    const clamped = Math.min(MAX_TICKET_TTL_SECS, Math.max(MIN_TICKET_TTL_SECS, rounded));
    return { ticket_ttl_secs: clamped };
  }
  return { ticket_ttl_secs: DEFAULT_TICKET_TTL_SECS };
}

function jsonError(
  status: number,
  code: ProxyErrorCode,
  error: string,
  upstreamStatus?: number,
): Response {
  const payload: ProxyErrorPayload = upstreamStatus === undefined
    ? { error, code }
    : { error, code, upstreamStatus };
  return Response.json(payload, { status });
}

export function resolveGatewayUrl(env: Record<string, string | undefined>): GatewayUrlResult {
  const raw = env.BOTY_GATEWAY_URL?.trim() ?? '';
  if (!raw) {
    return {
      ok: false,
      status: 503,
      payload: {
        code: 'NOT_CONFIGURED',
        error: 'BOTY_GATEWAY_URL is not configured on this service.',
      },
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return {
      ok: false,
      status: 503,
      payload: {
        code: 'NOT_CONFIGURED',
        error: 'BOTY_GATEWAY_URL is not a valid URL.',
      },
    };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      ok: false,
      status: 503,
      payload: {
        code: 'NOT_CONFIGURED',
        error: 'BOTY_GATEWAY_URL must use http or https.',
      },
    };
  }

  return { ok: true, url: raw.replace(/\/+$/, '') };
}

export async function resolveGatewayToken(
  gatewayUrl: string,
  deps: GatewayProxyDeps = {},
): Promise<GatewayTokenResult> {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const envToken = env.BOTY_GATEWAY_TOKEN?.trim();
  if (envToken) {
    return { ok: true, token: envToken, source: 'env' };
  }

  const metadataUrl = `${METADATA_IDENTITY_BASE}?audience=${encodeURIComponent(gatewayUrl)}`;
  const timeoutMs = deps.metadataTimeoutMs ?? DEFAULT_METADATA_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);

  try {
    const response = await fetchImpl(metadataUrl, {
      method: 'GET',
      headers: { 'Metadata-Flavor': 'Google' },
      signal: controller.signal,
    });
    if (!response.ok) {
      return {
        ok: false,
        status: 502,
        payload: {
          code: 'AUTH_FAILED',
          error: `GCP metadata server returned ${response.status} while fetching identity token.`,
          upstreamStatus: response.status,
        },
      };
    }

    const token = (await response.text()).trim();
    if (!token) {
      return {
        ok: false,
        status: 502,
        payload: {
          code: 'AUTH_FAILED',
          error: 'GCP metadata server returned an empty identity token.',
        },
      };
    }

    return { ok: true, token, source: 'metadata' };
  } catch {
    return {
      ok: false,
      status: 502,
      payload: {
        code: 'AUTH_FAILED',
        error:
          'Unable to obtain Boty gateway auth token (set BOTY_GATEWAY_TOKEN locally or run on Cloud Run with metadata server access).',
      },
    };
  } finally {
    clearTimeout(timer);
  }
}

export function isValidSessionId(sessionId: string): boolean {
  const trimmed = sessionId.trim();
  if (!trimmed || trimmed.length > 128) return false;
  return /^[a-zA-Z0-9._-]+$/.test(trimmed) && trimmed !== '.' && trimmed !== '..';
}

async function readUpstreamErrorMessage(response: Response): Promise<string> {
  try {
    const text = (await response.text()).trim();
    if (!text) return `boty-gateway returned HTTP ${response.status}`;
    try {
      const parsed: unknown = JSON.parse(text);
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        'error' in parsed &&
        typeof parsed.error === 'string'
      ) {
        return parsed.error;
      }
    } catch {
      // Plain text error body from axum
    }
    return text.slice(0, 500);
  } catch {
    return `boty-gateway returned HTTP ${response.status}`;
  }
}

async function resolveTargetAndAuth(
  deps: GatewayProxyDeps,
): Promise<{ ok: true; gatewayUrl: string; token: string } | { ok: false; response: Response }> {
  const env = deps.env ?? process.env;
  const urlResult = resolveGatewayUrl(env);
  if (!urlResult.ok) {
    return {
      ok: false,
      response: Response.json(urlResult.payload, { status: urlResult.status }),
    };
  }

  const tokenResult = await resolveGatewayToken(urlResult.url, deps);
  if (!tokenResult.ok) {
    return {
      ok: false,
      response: Response.json(tokenResult.payload, { status: tokenResult.status }),
    };
  }

  return { ok: true, gatewayUrl: urlResult.url, token: tokenResult.token };
}

export async function proxyCreateSession(
  body: Record<string, unknown> | undefined,
  deps: GatewayProxyDeps = {},
): Promise<Response> {
  const auth = await resolveTargetAndAuth(deps);
  if (!auth.ok) return auth.response;

  const fetchImpl = deps.fetchImpl ?? fetch;
  const sanitizedBody = sanitizeCreateSessionBody(body);
  let upstream: Response;
  try {
    upstream = await fetchImpl(`${auth.gatewayUrl}/api/sessions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${auth.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(sanitizedBody),
    });
  } catch {
    return jsonError(502, 'UNREACHABLE', 'Failed to reach boty-gateway while creating session.');
  }

  if (!upstream.ok) {
    const message = await readUpstreamErrorMessage(upstream);
    return jsonError(upstream.status, 'UPSTREAM_ERROR', message, upstream.status);
  }

  let data: CreateSessionResponse;
  try {
    data = (await upstream.json()) as CreateSessionResponse;
  } catch {
    return jsonError(502, 'UPSTREAM_ERROR', 'boty-gateway returned invalid JSON for create session.');
  }

  const proxyStreamUrl = `/api/boty/sessions/${encodeURIComponent(data.session_id)}/stream?ticket=${encodeURIComponent(data.ticket)}`;
  return Response.json(
    {
      ...data,
      stream_url: proxyStreamUrl,
    },
    { status: upstream.status },
  );
}

export async function proxySendMessage(
  sessionId: string,
  body: unknown,
  deps: GatewayProxyDeps = {},
): Promise<Response> {
  if (!isValidSessionId(sessionId)) {
    return jsonError(400, 'BAD_REQUEST', 'Invalid session id.');
  }

  if (
    typeof body !== 'object' ||
    body === null ||
    !('content' in body) ||
    typeof body.content !== 'string' ||
    !body.content.trim()
  ) {
    return jsonError(400, 'BAD_REQUEST', 'Message content must be a non-empty string.');
  }

  const content = body.content;

  const auth = await resolveTargetAndAuth(deps);
  if (!auth.ok) return auth.response;

  const fetchImpl = deps.fetchImpl ?? fetch;
  let upstream: Response;
  try {
    upstream = await fetchImpl(
      `${auth.gatewayUrl}/api/sessions/${encodeURIComponent(sessionId)}/messages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${auth.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ content }),
      },
    );
  } catch {
    return jsonError(502, 'UNREACHABLE', 'Failed to reach boty-gateway while sending message.');
  }

  if (!upstream.ok) {
    const message = await readUpstreamErrorMessage(upstream);
    return jsonError(upstream.status, 'UPSTREAM_ERROR', message, upstream.status);
  }

  const payload: unknown = await upstream.json();
  return Response.json(payload, { status: upstream.status });
}

export async function proxyCancelSession(
  sessionId: string,
  deps: GatewayProxyDeps = {},
): Promise<Response> {
  if (!isValidSessionId(sessionId)) {
    return jsonError(400, 'BAD_REQUEST', 'Invalid session id.');
  }

  const auth = await resolveTargetAndAuth(deps);
  if (!auth.ok) return auth.response;

  const fetchImpl = deps.fetchImpl ?? fetch;
  let upstream: Response;
  try {
    upstream = await fetchImpl(
      `${auth.gatewayUrl}/api/sessions/${encodeURIComponent(sessionId)}/cancel`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${auth.token}`,
        },
      },
    );
  } catch {
    return jsonError(502, 'UNREACHABLE', 'Failed to reach boty-gateway while cancelling session.');
  }

  if (!upstream.ok) {
    const message = await readUpstreamErrorMessage(upstream);
    return jsonError(upstream.status, 'UPSTREAM_ERROR', message, upstream.status);
  }

  const payload: unknown = await upstream.json();
  return Response.json(payload, { status: upstream.status });
}

export async function proxyStreamSession(
  sessionId: string,
  ticket: string | null,
  signal: AbortSignal | undefined,
  deps: GatewayProxyDeps = {},
): Promise<Response> {
  if (!isValidSessionId(sessionId)) {
    return jsonError(400, 'BAD_REQUEST', 'Invalid session id.');
  }

  const trimmedTicket = ticket?.trim() ?? '';
  if (!trimmedTicket) {
    return jsonError(401, 'UNAUTHORIZED', 'Missing stream ticket.');
  }

  const auth = await resolveTargetAndAuth(deps);
  if (!auth.ok) return auth.response;

  const fetchImpl = deps.fetchImpl ?? fetch;
  const upstreamUrl = `${auth.gatewayUrl}/api/sessions/${encodeURIComponent(sessionId)}/stream?ticket=${encodeURIComponent(trimmedTicket)}`;

  let upstream: Response;
  try {
    const init: RequestInit = {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${auth.token}`,
        Accept: 'text/event-stream',
      },
    };
    if (signal) {
      init.signal = signal;
    }
    upstream = await fetchImpl(upstreamUrl, init);
  } catch {
    return jsonError(502, 'UNREACHABLE', 'Failed to connect to boty-gateway event stream.');
  }

  if (!upstream.ok) {
    const message = await readUpstreamErrorMessage(upstream);
    return jsonError(upstream.status, 'UPSTREAM_ERROR', message, upstream.status);
  }

  if (!upstream.body) {
    return jsonError(502, 'UPSTREAM_ERROR', 'boty-gateway stream response had an empty body.');
  }

  return new Response(upstream.body, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}
