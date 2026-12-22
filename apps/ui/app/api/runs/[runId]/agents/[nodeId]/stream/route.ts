import { notFound } from 'next/navigation';
import type { NextRequest } from 'next/server';
import { getDataSource } from '@/lib/source';

export async function GET(request: NextRequest, { params }: {
  params: Promise<{ runId: string; nodeId: string }>;
}): Promise<Response> {
  const { runId, nodeId } = await params;
  const after = Number(request.nextUrl.searchParams.get('after') ?? 0);
  if (!Number.isSafeInteger(after) || after < 0) {
    return Response.json({ error: 'after must be a non-negative integer' }, { status: 400 });
  }

  const source = getDataSource();
  const run = await source.getRun(runId);
  if (!run?.dag?.nodes.some(node => node.id === nodeId)) notFound();
  return Response.json(await source.getNodeStream(runId, nodeId, after), {
    headers: { 'X-Run-Finished': String(run.events.some(event => event.kind === 'run.finished')) },
  });
}
