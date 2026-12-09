import type { StreamChunk } from '@factory/observability';
import { expect, it } from 'vitest';
import { buildTranscript, isNodeDone } from './transcript';

it('sorts shuffled chunks, merges contiguous text and preserves other entries', () => {
  const base = { runId: 'run', nodeId: 'builder', ts: '2026-01-01T00:00:00Z' };
  const chunks: StreamChunk[] = [
    { ...base, seq: 7, type: 'done', status: 'ok' },
    { ...base, seq: 2, type: 'text', text: ' world' },
    { ...base, seq: 5, type: 'text', text: 'Finished.' },
    { ...base, seq: 4, type: 'tool_result', name: 'check', output: 'ok', isError: false },
    { ...base, seq: 1, type: 'text', text: 'Hello' },
    { ...base, seq: 6, type: 'usage', model: 'builder', costUsd: 0.01, inputTokens: 10, cachedInputTokens: 2, outputTokens: 3 },
    { ...base, seq: 3, type: 'tool_call', name: 'check', input: '' },
  ];
  expect(buildTranscript(chunks)).toMatchObject([
    { seq: 1, type: 'text', text: 'Hello world' },
    { seq: 3, type: 'tool_call', name: 'check' },
    { seq: 4, type: 'tool_result', output: 'ok' },
    { seq: 5, type: 'text', text: 'Finished.' },
    { seq: 6, type: 'usage', costUsd: 0.01 },
    { seq: 7, type: 'done', status: 'ok' },
  ]);
  expect(isNodeDone(chunks)).toBe(true);
  expect(isNodeDone(chunks.filter(chunk => chunk.type !== 'done'))).toBe(false);
  expect(isNodeDone([])).toBe(false);
});
