import type { JSX } from 'react';
import Link from 'next/link';
import { connection } from 'next/server';
import { aggregateMetrics } from '@factory/observability';
import { Metrics } from '@/components/metrics';
import { getRunMetrics } from '@/lib/run-metrics';
import { getDataSource } from '@/lib/source';

export default async function Home(): Promise<JSX.Element> {
  await connection();
  const source = getDataSource();
  const summaries = await source.listRuns();
  const metrics = await Promise.all(summaries.map(async ({ id }) => {
    const run = await source.getRun(id);
    return run ? getRunMetrics(source, id, run) : null;
  }));

  return (
    <>
      <h1 className="text-3xl font-semibold">Runs</h1>
      <Metrics metrics={aggregateMetrics(metrics.filter(metric => metric !== null))} />
      <ul className="divide-y divide-slate-200 rounded-lg border border-slate-200 bg-white">
        {summaries.map(run => (
          <li key={run.id} className="flex flex-wrap items-center justify-between gap-3 p-4">
            <div>
              <Link href={`/runs/${encodeURIComponent(run.id)}`} className="font-medium text-blue-800 underline">
                {run.title}
              </Link>
              <p className="text-sm text-slate-600">{run.repo}</p>
            </div>
            <span className="rounded bg-slate-100 px-2 py-1 text-sm">{run.status}</span>
          </li>
        ))}
      </ul>
    </>
  );
}
