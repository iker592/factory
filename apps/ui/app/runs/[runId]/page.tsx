import type { JSX } from 'react';
import { notFound } from 'next/navigation';
import { connection } from 'next/server';
import { Metrics } from '@/components/metrics';
import { RunBoard } from '@/components/run-board';
import { getRunMetrics } from '@/lib/run-metrics';
import { getDataSource } from '@/lib/source';
import { buildTraceExplorerUrl } from '@/lib/trace-url';

export default async function RunPage({ params }: { params: Promise<{ runId: string }> }): Promise<JSX.Element> {
  await connection();
  const { runId } = await params;
  const source = getDataSource();
  const run = await source.getRun(runId);
  if (!run) notFound();
  const queued = run.events.find(event => event.kind === 'run.queued');

  return (
    <>
      <div>
        <h1 className="text-3xl font-semibold">{queued?.title ?? runId}</h1>
        {queued && <p className="mt-1 text-slate-600">{queued.repo}</p>}
        {run.traceId && (
          <p className="mt-1 text-sm">
            <a
              href={buildTraceExplorerUrl(run.traceId)}
              target="_blank"
              rel="noopener noreferrer"
              className="font-medium text-blue-800 underline"
            >
              View trace
            </a>
          </p>
        )}
      </div>
      <Metrics metrics={await getRunMetrics(source, runId, run)} />
      <RunBoard key={runId} runId={runId} initial={run.events} initialDag={run.dag} />
    </>
  );
}
