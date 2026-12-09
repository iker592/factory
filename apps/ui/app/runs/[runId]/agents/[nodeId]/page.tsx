import type { JSX } from 'react';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { connection } from 'next/server';
import { AgentStream } from '@/components/agent-stream';
import { getDataSource } from '@/lib/source';

export default async function AgentPage({ params }: {
  params: Promise<{ runId: string; nodeId: string }>;
}): Promise<JSX.Element> {
  await connection();
  const { runId, nodeId } = await params;
  const source = getDataSource();
  const run = await source.getRun(runId);
  const node = run?.dag?.nodes.find(node => node.id === nodeId);
  if (!run || !node) notFound();

  const path = `/runs/${encodeURIComponent(runId)}`;
  return (
    <>
      <div>
        <Link href={path} className="text-sm text-blue-800 underline">Back to run</Link>
        <h1 className="mt-2 text-3xl font-semibold">{node.id}</h1>
        <p className="mt-1 text-slate-600">{node.role} · {node.model}</p>
      </div>
      <AgentStream
        key={JSON.stringify([runId, nodeId])}
        endpoint={`/api${path}/agents/${encodeURIComponent(nodeId)}/stream`}
        initial={await source.getNodeStream(runId, nodeId)}
        runFinished={run.events.some(event => event.kind === 'run.finished')}
      />
    </>
  );
}
