import type { NextRequest } from 'next/server';
import { proxyCancelSession } from '@/lib/boty/gateway-proxy';

export const dynamic = 'force-dynamic';

export async function POST(
  _request: NextRequest,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return proxyCancelSession(id);
}
