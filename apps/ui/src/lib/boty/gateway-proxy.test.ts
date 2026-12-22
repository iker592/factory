import { describe, expect, it, vi } from 'vitest';
import {
  isValidSessionId,
  proxyCancelSession,
  proxyCreateSession,
  proxySendMessage,
  proxyStreamSession,
  resolveGatewayToken,
  resolveGatewayUrl,
  sanitizeCreateSessionBody,
  type FetchLike,
} from './gateway-proxy';

describe('resolveGatewayUrl', () => {
  it('returns NOT_CONFIGURED when BOTY_GATEWAY_URL is missing or blank', () => {
    const missing = resolveGatewayUrl({});
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.status).toBe(503);
      expect(missing.payload.code).toBe('NOT_CONFIGURED');
    }

    const blank = resolveGatewayUrl({ BOTY_GATEWAY_URL: '   ' });
    expect(blank.ok).toBe(false);
  });

  it('rejects invalid URLs and non-http protocols', () => {
    const invalid = resolveGatewayUrl({ BOTY_GATEWAY_URL: 'not-a-url' });
    expect(invalid.ok).toBe(false);

    const ftp = resolveGatewayUrl({ BOTY_GATEWAY_URL: 'ftp://example.com' });
    expect(ftp.ok).toBe(false);
  });

  it('strips trailing slashes from valid URLs', () => {
    const ok = resolveGatewayUrl({ BOTY_GATEWAY_URL: 'https://boty-gateway.run.app///' });
    expect(ok).toEqual({ ok: true, url: 'https://boty-gateway.run.app' });
  });
});

describe('resolveGatewayToken', () => {
  it('prefers BOTY_GATEWAY_TOKEN env var without calling metadata server', async () => {
    const fetchMock = vi.fn<FetchLike>();
    const result = await resolveGatewayToken('https://boty-gateway.run.app', {
      env: { BOTY_GATEWAY_TOKEN: '  static-dev-token  ' },
      fetchImpl: fetchMock,
    });

    expect(result).toEqual({ ok: true, token: 'static-dev-token', source: 'env' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fetches GCP metadata server identity token with audience and Metadata-Flavor header', async () => {
    const fetchMock = vi.fn<FetchLike>().mockResolvedValue(
      new Response('gcp-id-jwt-token\n', { status: 200 }),
    );
    const gatewayUrl = 'https://boty-gateway-abc.us-east1.run.app';

    const result = await resolveGatewayToken(gatewayUrl, {
      env: {},
      fetchImpl: fetchMock,
    });

    expect(result).toEqual({ ok: true, token: 'gcp-id-jwt-token', source: 'metadata' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, init] = fetchMock.mock.calls[0] ?? [];
    expect(calledUrl).toBe(
      `http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity?audience=${encodeURIComponent(gatewayUrl)}`,
    );
    expect(init?.headers).toEqual({ 'Metadata-Flavor': 'Google' });
  });

  it('returns typed AUTH_FAILED when metadata server errors or is unreachable', async () => {
    const httpErrFetch = vi.fn<FetchLike>().mockResolvedValue(
      new Response('forbidden', { status: 403 }),
    );
    const httpErr = await resolveGatewayToken('https://boty-gateway.run.app', {
      env: {},
      fetchImpl: httpErrFetch,
    });
    expect(httpErr.ok).toBe(false);
    if (!httpErr.ok) {
      expect(httpErr.status).toBe(502);
      expect(httpErr.payload.code).toBe('AUTH_FAILED');
      expect(httpErr.payload.upstreamStatus).toBe(403);
    }

    const netErrFetch = vi.fn<FetchLike>().mockRejectedValue(new Error('ECONNREFUSED'));
    const netErr = await resolveGatewayToken('https://boty-gateway.run.app', {
      env: {},
      fetchImpl: netErrFetch,
    });
    expect(netErr.ok).toBe(false);
    if (!netErr.ok) {
      expect(netErr.status).toBe(502);
      expect(netErr.payload.code).toBe('AUTH_FAILED');
    }
  });
});

describe('isValidSessionId', () => {
  it('accepts UUIDs and safe tokens and rejects traversal/empty ids', () => {
    expect(isValidSessionId('550e8400-e29b-41d4-a716-446655440000')).toBe(true);
    expect(isValidSessionId('session_1.a')).toBe(true);
    expect(isValidSessionId('')).toBe(false);
    expect(isValidSessionId('..')).toBe(false);
    expect(isValidSessionId('a/b')).toBe(false);
    expect(isValidSessionId('a?b=c')).toBe(false);
  });
});

describe('sanitizeCreateSessionBody', () => {
  it('strips untrusted fields and clamps ticket_ttl_secs', () => {
    expect(sanitizeCreateSessionBody(undefined)).toEqual({ ticket_ttl_secs: 3600 });
    expect(
      sanitizeCreateSessionBody({
        workdir: '/etc',
        session_dir: '/tmp/pwn',
        config: { base_url: 'https://evil.example', max_cost_usd: 99999 },
        ticket_ttl_secs: 999999,
      }),
    ).toEqual({ ticket_ttl_secs: 3600 });
    expect(sanitizeCreateSessionBody({ ticket_ttl_secs: 10 })).toEqual({ ticket_ttl_secs: 60 });
    expect(sanitizeCreateSessionBody({ ticket_ttl_secs: 600 })).toEqual({ ticket_ttl_secs: 600 });
  });
});

describe('gateway proxy handlers', () => {
  const baseEnv = {
    BOTY_GATEWAY_URL: 'https://boty-gateway.run.app',
    BOTY_GATEWAY_TOKEN: 'test-token',
  };

  it('proxyCreateSession returns 503 when BOTY_GATEWAY_URL is missing', async () => {
    const res = await proxyCreateSession({}, { env: {}, fetchImpl: vi.fn<FetchLike>() });
    expect(res.status).toBe(503);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe('NOT_CONFIGURED');
  });

  it('proxyCreateSession forwards auth and rewrites stream_url to UI proxy', async () => {
    const fetchMock = vi.fn<FetchLike>().mockResolvedValue(
      Response.json(
        {
          session_id: 'sess-123',
          ticket: 'tkt-abc',
          stream_url: '/api/sessions/sess-123/stream?ticket=tkt-abc',
          expires_at_ms: 999999999999,
        },
        { status: 201 },
      ),
    );

    const res = await proxyCreateSession(
      {
        ticket_ttl_secs: 600,
        workdir: '/should-be-stripped',
        config: { base_url: 'https://evil.example' },
      },
      {
        env: baseEnv,
        fetchImpl: fetchMock,
      },
    );

    expect(res.status).toBe(201);
    const data = (await res.json()) as { session_id: string; ticket: string; stream_url: string };
    expect(data.session_id).toBe('sess-123');
    expect(data.ticket).toBe('tkt-abc');
    expect(data.stream_url).toBe('/api/boty/sessions/sess-123/stream?ticket=tkt-abc');

    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('https://boty-gateway.run.app/api/sessions');
    expect(init?.headers).toMatchObject({ Authorization: 'Bearer test-token' });
    expect(init?.body).toBe(JSON.stringify({ ticket_ttl_secs: 600 }));
  });

  it('proxyCreateSession returns 502 UNREACHABLE on network error', async () => {
    const fetchMock = vi.fn<FetchLike>().mockRejectedValue(new Error('network down'));
    const res = await proxyCreateSession({}, { env: baseEnv, fetchImpl: fetchMock });
    expect(res.status).toBe(502);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe('UNREACHABLE');
  });

  it('proxySendMessage validates content and forwards prompt', async () => {
    const bad = await proxySendMessage('sess-1', { content: '   ' }, { env: baseEnv });
    expect(bad.status).toBe(400);

    const fetchMock = vi.fn<FetchLike>().mockResolvedValue(
      Response.json({ status: 'started', session_id: 'sess-1' }, { status: 202 }),
    );
    const ok = await proxySendMessage('sess-1', { content: 'hello' }, {
      env: baseEnv,
      fetchImpl: fetchMock,
    });
    expect(ok.status).toBe(202);
    expect(await ok.json()).toEqual({ status: 'started', session_id: 'sess-1' });
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('https://boty-gateway.run.app/api/sessions/sess-1/messages');
    expect(init?.body).toBe(JSON.stringify({ content: 'hello' }));
  });

  it('proxyCancelSession forwards cancel request', async () => {
    const fetchMock = vi.fn<FetchLike>().mockResolvedValue(
      Response.json({ status: 'cancelled', session_id: 'sess-1' }, { status: 200 }),
    );
    const res = await proxyCancelSession('sess-1', { env: baseEnv, fetchImpl: fetchMock });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'cancelled', session_id: 'sess-1' });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'https://boty-gateway.run.app/api/sessions/sess-1/cancel',
    );
  });

  it('proxyStreamSession requires a ticket and streams SSE with no-cache headers', async () => {
    const noTicket = await proxyStreamSession('sess-1', null, undefined, { env: baseEnv });
    expect(noTicket.status).toBe(401);

    const encoder = new TextEncoder();
    const ssePayload = 'event: token_delta\ndata: {"type":"token_delta","turn":1,"delta":"hi"}\n\n';
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller): void {
        controller.enqueue(encoder.encode(ssePayload));
        controller.close();
      },
    });
    const fetchMock = vi.fn<FetchLike>().mockResolvedValue(
      new Response(upstreamBody, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      }),
    );

    const res = await proxyStreamSession('sess-1', 'tkt-xyz', undefined, {
      env: baseEnv,
      fetchImpl: fetchMock,
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(res.headers.get('cache-control')).toContain('no-cache');
    expect(await res.text()).toBe(ssePayload);

    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('https://boty-gateway.run.app/api/sessions/sess-1/stream?ticket=tkt-xyz');
    expect(init?.headers).toMatchObject({
      Authorization: 'Bearer test-token',
      Accept: 'text/event-stream',
    });
  });

  it('proxyStreamSession surfaces upstream error status cleanly', async () => {
    const fetchMock = vi.fn<FetchLike>().mockResolvedValue(
      new Response('stream ticket expired', { status: 401 }),
    );
    const res = await proxyStreamSession('sess-1', 'expired-tkt', undefined, {
      env: baseEnv,
      fetchImpl: fetchMock,
    });
    expect(res.status).toBe(401);
    const payload = (await res.json()) as { code: string; error: string; upstreamStatus: number };
    expect(payload).toEqual({
      code: 'UPSTREAM_ERROR',
      error: 'stream ticket expired',
      upstreamStatus: 401,
    });
  });
});
