'use client';

import { useState, type JSX } from 'react';
import type { RawEventRecord, TranscriptEditRecord } from '@/lib/boty/session-reducer';

type DrawerTab = 'edits' | 'raw';

function shortHash(hash: string): string {
  return hash.length > 10 ? hash.slice(0, 10) : hash;
}

export function EventDrawer({
  transcriptEdits,
  rawEvents,
  onClose,
}: {
  transcriptEdits: TranscriptEditRecord[];
  rawEvents: RawEventRecord[];
  onClose: () => void;
}): JSX.Element {
  const [tab, setTab] = useState<DrawerTab>('edits');

  return (
    <aside className="flex h-full w-full flex-col border-t border-slate-200 bg-slate-50 lg:w-96 lg:border-t-0 lg:border-l">
      <div className="flex items-center justify-between border-b border-slate-200 bg-white px-3 py-2">
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setTab('edits')}
            className={`rounded px-2 py-1 text-xs font-medium ${
              tab === 'edits'
                ? 'bg-slate-900 text-white'
                : 'text-slate-600 hover:bg-slate-100'
            }`}
          >
            Transcript Edits ({transcriptEdits.length})
          </button>
          <button
            type="button"
            onClick={() => setTab('raw')}
            className={`rounded px-2 py-1 text-xs font-medium ${
              tab === 'raw'
                ? 'bg-slate-900 text-white'
                : 'text-slate-600 hover:bg-slate-100'
            }`}
          >
            Raw JSON ({rawEvents.length})
          </button>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rounded px-2 py-1 text-xs text-slate-500 hover:bg-slate-100 hover:text-slate-800"
          aria-label="Close events drawer"
        >
          ✕
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-3">
        {tab === 'edits' ? (
          transcriptEdits.length === 0 ? (
            <p className="text-xs text-slate-500">
              No <code>transcript_edited</code> events recorded in this session yet.
            </p>
          ) : (
            <ul className="space-y-2">
              {transcriptEdits.map(edit => (
                <li
                  key={edit.id}
                  className="rounded border border-slate-200 bg-white p-2.5 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono font-semibold text-slate-900">
                      Turn {edit.turn} · {edit.messageCount} msgs
                    </span>
                    <span
                      className={`rounded px-1.5 py-0.5 font-mono text-[11px] ${
                        edit.reverted
                          ? 'bg-amber-100 text-amber-800'
                          : 'bg-emerald-100 text-emerald-800'
                      }`}
                    >
                      {edit.reverted ? 'reverted' : 'applied'}
                    </span>
                  </div>
                  <p className="mt-1 font-mono text-[11px] text-slate-600">
                    {shortHash(edit.previousSha256)} → {shortHash(edit.newSha256)}
                  </p>
                  {edit.reason && (
                    <p className="mt-1 text-slate-700">{edit.reason}</p>
                  )}
                </li>
              ))}
            </ul>
          )
        ) : rawEvents.length === 0 ? (
          <p className="text-xs text-slate-500">No SSE events received yet.</p>
        ) : (
          <ul className="space-y-2">
            {[...rawEvents].reverse().map(record => (
              <li
                key={record.seq}
                className="rounded border border-slate-200 bg-white p-2 font-mono text-[11px]"
              >
                <div className="mb-1 flex items-center justify-between text-slate-500">
                  <span className="rounded bg-slate-100 px-1.5 py-0.5 font-semibold text-slate-800">
                    #{record.seq} {record.event.type}
                  </span>
                  <span>{new Date(record.receivedAtMs).toLocaleTimeString()}</span>
                </div>
                <pre className="max-h-48 overflow-auto whitespace-pre-wrap wrap-break-word text-slate-700">
                  {JSON.stringify(record.event, null, 2)}
                </pre>
              </li>
            ))}
          </ul>
        )}
      </div>
    </aside>
  );
}
