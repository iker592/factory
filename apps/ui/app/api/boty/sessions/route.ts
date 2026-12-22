import type { NextRequest } from 'next/server';
import { proxyCreateSession } from '@/lib/boty/gateway-proxy';

export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest): Promise<Response> {
  let body: Record<string, unknown> | undefined;
  const contentLength = request.headers.get('content-length');
  if (contentLength !== '0') {
    const raw = await request.text();
    if (raw.trim().length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return Response.json(
          { error: 'Request body must be valid JSON.', code: 'BAD_REQUEST' },
          { status: 400 },
        );
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return Response.json(
          { error: 'Request body must be a JSON object.', code: 'BAD_REQUEST' },
          { status: 400 },
        );
      }
      body = parsed as Record<string, unknown>;
    }
  }

  return proxyCreateSession(body);
}
