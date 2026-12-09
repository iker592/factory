'use client';

import type { JSX } from 'react';
import type { StreamChunk } from '@factory/observability';
import { buildTranscript, isNodeDone } from '@/lib/transcript';
import { usePoll } from './use-poll';

function describe(entry: StreamChunk): string {
  switch (entry.type) {
    case 'text': return entry.text;
    case 'tool_call': return `Tool call · ${entry.name}\n${entry.input}`;
    case 'tool_result':
      return `${entry.isError ? 'Tool error' : 'Tool result'} · ${entry.name}\n${entry.output}`;
    case 'usage':
      return `Usage · ${entry.model} · ${entry.inputTokens} input (${entry.cachedInputTokens} cached), ${entry.outputTokens} output · $${entry.costUsd.toFixed(4)}`;
    case 'done': return `Done · ${entry.status}${entry.error ? ` · ${entry.error}` : ''}`;
  }
}

export function AgentStream({ endpoint, initial, runFinished }: {
  endpoint: string;
  initial: StreamChunk[];
  runFinished: boolean;
}): JSX.Element {
  const { items, finished } = usePoll(initial, endpoint, items => runFinished || isNodeDone(items));
  const entries = buildTranscript(items);
  return (
    <section className="rounded-lg border border-slate-200 bg-white p-5">
      <h2 className="text-lg font-semibold">{finished ? 'Transcript' : 'Live stream'}</h2>
      {entries.length === 0 && (
        <p className="mt-2 text-sm text-slate-600">
          {finished ? 'No agent output.' : 'Waiting for agent output…'}
        </p>
      )}
      <ol className="mt-2 divide-y divide-slate-100">
        {entries.map(entry => (
          <li key={entry.seq} className="whitespace-pre-wrap wrap-break-word py-2 font-mono text-sm">
            {describe(entry)}
          </li>
        ))}
      </ol>
    </section>
  );
}
