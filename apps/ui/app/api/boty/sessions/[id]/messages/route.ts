import type { NextRequest } from 'next/server';
import { proxySendMessage } from '@/lib/boty/gateway-proxy';

export const dynamic = 'force-dynamic';

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json(
      { error: 'Request body must be valid JSON.', code: 'BAD_REQUEST' },
      { status: 400 },
    );
  }
  return proxySendMessage(id, body);
}
