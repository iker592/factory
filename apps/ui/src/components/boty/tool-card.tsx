'use client';

import { useState, type JSX } from 'react';
import type { ToolConversationItem } from '@/lib/boty/session-reducer';

function formatDuration(durationMs: number | null): string | null {
  if (durationMs === null) return null;
  if (durationMs < 1000) return `${durationMs}ms`;
  return `${(durationMs / 1000).toFixed(2)}s`;
}

function statusBadge(item: ToolConversationItem): { label: string; className: string } {
  switch (item.status) {
    case 'running':
      return { label: 'running', className: 'bg-sky-500/20 text-sky-300 border-sky-500/40' };
    case 'completed':
      return {
        label: `exit ${item.exitCode ?? 0}`,
        className: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40',
      };
    case 'timed_out':
      return { label: 'timed out', className: 'bg-amber-500/20 text-amber-300 border-amber-500/40' };
    case 'cancelled':
      return { label: 'cancelled', className: 'bg-slate-500/20 text-slate-300 border-slate-500/40' };
    case 'failed':
      return {
        label: item.exitCode !== null ? `exit ${item.exitCode}` : 'failed',
        className: 'bg-rose-500/20 text-rose-300 border-rose-500/40',
      };
  }
}

export function ToolCard({ item }: { item: ToolConversationItem }): JSX.Element {
  const [userExpanded, setUserExpanded] = useState<boolean | null>(null);
  const isExpanded = userExpanded ?? (item.status === 'running' || item.status === 'failed' || item.status === 'timed_out');
  const badge = statusBadge(item);
  const duration = formatDuration(item.durationMs);
  const hasOutput = item.stdout.length > 0 || item.stderr.length > 0;

  return (
    <div className="overflow-hidden rounded-lg border border-slate-800 bg-slate-950 text-slate-100 shadow-sm">
      <button
        type="button"
        onClick={() => setUserExpanded(!isExpanded)}
        className="flex w-full items-center justify-between gap-3 bg-slate-900 px-3 py-2 text-left hover:bg-slate-800/80"
        aria-expanded={isExpanded}
      >
        <div className="flex min-w-0 items-center gap-2 font-mono text-xs">
          <span className="text-slate-400 select-none">{isExpanded ? '▾' : '▸'}</span>
          <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[11px] text-slate-300">
            {item.tool}
          </span>
          <span className="truncate text-emerald-300">
            $ {item.command}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-2 font-mono text-[11px]">
          {item.truncated && (
            <span className="rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-amber-300">
              truncated
            </span>
          )}
          {duration && <span className="text-slate-400">{duration}</span>}
          <span className={`rounded border px-1.5 py-0.5 ${badge.className}`}>
            {badge.label}
          </span>
        </div>
      </button>

      {isExpanded && (
        <div className="border-t border-slate-800 px-3 py-2 font-mono text-xs">
          {!hasOutput ? (
            <p className="text-slate-500">
              {item.status === 'running' ? 'Waiting for output…' : '(no output)'}
            </p>
          ) : (
            <div className="max-h-80 space-y-2 overflow-y-auto">
              {item.stdout.length > 0 && (
                <pre className="whitespace-pre-wrap wrap-break-word text-slate-100">{item.stdout}</pre>
              )}
              {item.stderr.length > 0 && (
                <pre className="whitespace-pre-wrap wrap-break-word text-rose-300">{item.stderr}</pre>
              )}
            </div>
          )}
          {item.outputPath && (
            <p className="mt-2 border-t border-slate-800 pt-1.5 text-[11px] text-slate-400">
              Full output: <code>{item.outputPath}</code>
            </p>
          )}
        </div>
      )}
    </div>
  );
}
