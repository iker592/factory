import { notFound } from 'next/navigation';
import type { NextRequest } from 'next/server';
import { getDataSource } from '@/lib/source';

export async function GET(request: NextRequest, { params }: { params: Promise<{ runId: string }> }): Promise<Response> {
  const { runId } = await params;
  const after = Number(request.nextUrl.searchParams.get('after') ?? 0);
  if (!Number.isSafeInteger(after) || after < 0) {
    return Response.json({ error: 'after must be a non-negative integer' }, { status: 400 });
  }

  const source = getDataSource();
  if (!await source.getRun(runId)) notFound();
  return Response.json(await source.getBoardEvents(runId, after));
}
