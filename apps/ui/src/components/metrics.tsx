import type { JSX } from 'react';
import type { FactoryMetrics, RunMetrics } from '@factory/observability';

const percent = new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 1 });
const usd = new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'USD', maximumFractionDigits: 4,
});

export function Metrics({ metrics }: { metrics: FactoryMetrics | RunMetrics }): JSX.Element {
  const factory = 'passRate' in metrics;
  const failures = Object.entries(metrics.failureTypes).sort(([a], [b]) => a.localeCompare(b));
  const rows = [
    factory
      ? ['Pass rate', percent.format(metrics.passRate)]
      : ['Status', metrics.status],
    factory
      ? ['Mean retries', metrics.meanRetries.toFixed(2)]
      : ['Retries', String(metrics.retries)],
    ['Failure types', failures.map(([type, count]) => `${type} (${count})`).join(', ') || 'None'],
    ['Cost (USD)', usd.format(metrics.costUsd)],
    ['Cache-hit rate', percent.format(metrics.cacheHitRate)],
  ];
  return (
    <section className="rounded-lg border border-slate-200 bg-white p-5">
      <h2 className="mb-3 text-lg font-semibold">{factory ? 'Factory metrics' : 'Run metrics'}</h2>
      <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
        {rows.map(([label, value]) => (
          <div key={label}>
            <dt className="text-sm text-slate-600">{label}</dt>
            <dd className="font-medium">{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
