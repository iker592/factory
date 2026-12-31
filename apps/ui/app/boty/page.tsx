import type { JSX } from 'react';
import Link from 'next/link';
import { connection } from 'next/server';
import { BotyConsole } from '@/components/boty/boty-console';
import { getDataSource } from '@/lib/source';
import { buildTraceExplorerUrl } from '@/lib/trace-url';

export default async function BotyPage(): Promise<JSX.Element> {
  await connection();
  const gatewayConfigured = Boolean(process.env.BOTY_GATEWAY_URL?.trim());
  const runs = await getDataSource().listRuns();

  return (
    <>
      <BotyConsole gatewayConfigured={gatewayConfigured} />
      <section className="mt-6">
        <h2 className="text-lg font-semibold">Recent runs</h2>
        <p className="mt-1 text-sm text-slate-600">
          Each ticket run shares one Cloud Trace id across its pods.
        </p>
        <ul className="mt-3 divide-y divide-slate-200 rounded-lg border border-slate-200 bg-white">
          {runs.map(run => (
            <li key={run.id} className="flex flex-wrap items-center justify-between gap-3 p-3">
              <div className="min-w-0">
                <Link
                  href={`/runs/${encodeURIComponent(run.id)}`}
                  className="font-medium text-blue-800 underline"
                >
                  {run.title}
                </Link>
                <p className="text-sm text-slate-600">{run.repo}</p>
              </div>
              <div className="flex items-center gap-3">
                <span className="rounded bg-slate-100 px-2 py-1 text-sm">{run.status}</span>
                {run.traceId && (
                  <a
                    href={buildTraceExplorerUrl(run.traceId)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-sm font-medium text-blue-800 underline"
                  >
                    View trace
                  </a>
                )}
              </div>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}
