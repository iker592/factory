import type { NextRequest } from 'next/server';
import { proxyStreamSession } from '@/lib/boty/gateway-proxy';

export const dynamic = 'force-dynamic';

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  const ticket = request.nextUrl.searchParams.get('ticket');
  return proxyStreamSession(id, ticket, request.signal);
}
