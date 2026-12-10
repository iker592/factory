'use client';

import type { JSX } from 'react';
import type { BoardEvent, DagSpec } from '@factory/observability';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback } from 'react';
import { layoutDag, nodeHeight, nodeStatuses, nodeWidth, type NodeStatus } from '@/lib/dag';
import { usePoll } from './use-poll';

const colors: Record<NodeStatus['status'], string> = {
  pending: 'fill-slate-100 stroke-slate-400',
  running: 'fill-blue-100 stroke-blue-600',
  passed: 'fill-emerald-100 stroke-emerald-600',
  failed: 'fill-red-100 stroke-red-600',
  skipped: 'fill-amber-100 stroke-amber-600',
};

function Dag({ dag, events, runPath }: { dag: DagSpec; events: BoardEvent[]; runPath: string }): JSX.Element {
  const { nodes, edges, width, height } = layoutDag(dag);
  const statuses = nodeStatuses(events);

  return (
    <div className="overflow-x-auto">
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-labelledby="dag-heading">
        <defs>
          <marker id="dag-arrow" viewBox="0 0 8 8" markerWidth="8" markerHeight="8" refX="8" refY="4" orient="auto">
            <path d="M0 0 L8 4 L0 8 Z" className="fill-slate-500" />
          </marker>
        </defs>
        {edges.map(({ from, to, ...coordinates }) => (
          <line key={JSON.stringify([from, to])} {...coordinates} className="stroke-slate-500" markerEnd="url(#dag-arrow)" />
        ))}
        {nodes.map(node => {
          const { status, attempts } = statuses[node.id] ?? { status: 'pending', attempts: 0 };
          const label = attempts ? `${status} · attempt ${attempts}` : status;
          return (
            <Link key={node.id} href={`${runPath}/agents/${encodeURIComponent(node.id)}`} aria-label={`${node.id}, ${label}`}>
              <g transform={`translate(${node.x} ${node.y})`}>
                <rect width={nodeWidth} height={nodeHeight} rx="6" className={colors[status]} />
                <text x={nodeWidth / 2} y="25" textAnchor="middle" className="fill-slate-900 text-sm font-semibold underline">
                  {node.id}
                </text>
                <text x={nodeWidth / 2} y="44" textAnchor="middle" className="fill-slate-700 text-xs">{label}</text>
              </g>
            </Link>
          );
        })}
      </svg>
    </div>
  );
}

function describe(event: BoardEvent): string {
  switch (event.kind) {
    case 'run.queued': return 'Run queued';
    case 'dag.submitted': return 'DAG submitted';
    case 'dag.rejected': return `DAG rejected · ${event.reasons.join(', ')}`;
    case 'node.started': return `${event.nodeId} started attempt ${event.attempt}`;
    case 'node.message': return `${event.nodeId} → ${event.to ?? 'board'} · ${event.text}`;
    case 'node.check':
      return `${event.nodeId} · ${event.check} ${event.passed ? 'passed' : 'failed'}`;
    case 'node.finished': return `${event.nodeId} ${event.status} on attempt ${event.attempt}`;
    case 'run.finished': return `Run ${event.status}`;
  }
}

function isRunDone(events: BoardEvent[]): boolean {
  return events.some(event => event.kind === 'run.finished');
}

export function RunBoard({ runId, initial, initialDag }: {
  runId: string;
  initial: BoardEvent[];
  initialDag: DagSpec | null;
}): JSX.Element {
  const router = useRouter();
  const refresh = useCallback(() => router.refresh(), [router]);
  const id = encodeURIComponent(runId);
  const { items, finished } = usePoll(initial, `/api/runs/${id}/events`, isRunDone, refresh);
  const events = [...items].sort((a, b) => a.seq - b.seq);
  const dag = events.findLast(event => event.kind === 'dag.submitted')?.dag ?? initialDag;

  return (
    <>
      <section className="rounded-lg border border-slate-200 bg-white p-5">
        <h2 id="dag-heading" className="text-lg font-semibold">DAG</h2>
        {dag ? <Dag dag={dag} events={events} runPath={`/runs/${id}`} /> : <p>No DAG available.</p>}
      </section>
      <section className="rounded-lg border border-slate-200 bg-white p-5">
        <div className="flex items-center justify-between gap-4">
          <h2 className="text-lg font-semibold">Board</h2>
          {!finished && <span className="text-sm text-blue-800">Live</span>}
        </div>
        <ol className="mt-2 divide-y divide-slate-100">
          {events.map(event => (
            <li key={event.seq} className="flex flex-wrap gap-x-4 gap-y-1 py-2 text-sm">
              <time dateTime={event.ts} className="font-mono text-slate-600">{event.ts.slice(11, 23)} UTC</time>
              <span>{describe(event)}</span>
            </li>
          ))}
        </ol>
      </section>
    </>
  );
}
