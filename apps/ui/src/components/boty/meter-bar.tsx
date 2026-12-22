'use client';

import type { JSX } from 'react';
import type { MeterSnapshot, SessionStatus } from '@/lib/boty/session-reducer';

function formatTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(2)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return String(count);
}

export function MeterBar({
  meter,
  status,
  transcriptEditCount,
  rawEventCount,
  drawerOpen,
  onToggleDrawer,
}: {
  meter: MeterSnapshot | null;
  status: SessionStatus;
  transcriptEditCount: number;
  rawEventCount: number;
  drawerOpen: boolean;
  onToggleDrawer: () => void;
}): JSX.Element {
  return (
    <div className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-white/95 px-4 py-2.5 text-xs backdrop-blur">
      {meter ? (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-slate-700">
          <span>
            <span className="text-slate-400">turn</span>{' '}
            <strong className="text-slate-900">{meter.turn}</strong>
          </span>
          <span>
            <span className="text-slate-400">ctx</span>{' '}
            <strong className="text-slate-900">
              {formatTokens(meter.contextTokens)}
              {meter.contextWindow !== null ? `/${formatTokens(meter.contextWindow)}` : ''}
            </strong>
          </span>
          <span>
            <span className="text-slate-400">in/cached/out</span>{' '}
            <strong className="text-slate-900">
              {formatTokens(meter.inputTokens)}/{formatTokens(meter.cachedTokens)}/{formatTokens(meter.outputTokens)}
            </strong>
          </span>
          <span>
            <span className="text-slate-400">cost</span>{' '}
            <strong className="text-slate-900">${meter.costUsd.toFixed(4)}</strong>
          </span>
          <span>
            <span className="text-slate-400">elapsed</span>{' '}
            <strong className="text-slate-900">{meter.elapsedS.toFixed(1)}s</strong>
          </span>
        </div>
      ) : (
        <div className="font-mono text-slate-500">
          {status === 'streaming' ? 'Turn in progress… waiting for meter' : 'No turn metrics yet'}
        </div>
      )}

      <button
        type="button"
        onClick={onToggleDrawer}
        className={`rounded border px-2.5 py-1 text-xs font-medium transition ${
          drawerOpen
            ? 'border-slate-900 bg-slate-900 text-white'
            : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100'
        }`}
      >
        Events ({rawEventCount}
        {transcriptEditCount > 0 ? ` · ${transcriptEditCount} edits` : ''})
      </button>
    </div>
  );
}
