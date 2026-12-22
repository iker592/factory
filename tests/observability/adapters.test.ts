import { describe, expect, it, vi } from 'vitest';
import { computeRunMetrics, fromW1BoardLines, fromW1Dag, fromW2Transcript } from '../../packages/observability/src/index.js';
import type { W2StreamEvent, W2TranscriptEntry, W2Usage } from '../../packages/observability/src/index.js';

const runId = 'run-1';
const start = Date.parse('2026-12-09T12:00:00Z');

describe('W1 adapters', () => {
  it('projects a DAG into W4 and resolves models by role', () => {
    const budget = { maxAttempts: 2, timeoutMs: 1000 };
    expect(fromW1Dag(runId, {
      nodes: [
        { id: 'build', role: 'builder', task: 'Patch', fileScope: ['src'], inputs: [], budget },
        { id: 'verify', role: 'verifier', task: 'Check', fileScope: [], inputs: ['build'], budget },
      ],
      edges: [{ from: 'build', to: 'verify' }],
      maxParallelism: 1,
      totalBudgetCap: 2,
    }, (role) => `model-${role}`)).toEqual({
      runId,
      nodes: [
        { id: 'build', role: 'builder', model: 'model-builder', fileScope: ['src'] },
        { id: 'verify', role: 'verifier', model: 'model-verifier', fileScope: [] },
      ],
      edges: [{ from: 'build', to: 'verify' }],
    });
  });

  it('preserves source sequence and counts retries for a failed run', () => {
    const nodeId = 'build';
    const events = fromW1BoardLines(runId, [
      { type: 'dag_start', timestamp: start, data: { totalNodes: 1 } },
      { type: 'node_start', nodeId, timestamp: start + 1, data: { role: 'builder', task: 'Patch' } },
      { type: 'node_failed', nodeId, timestamp: start + 2, data: { attempts: 2, error: 'Tests failed' } },
      { type: 'dag_failed', timestamp: start + 3, data: { totalNodes: 1, successfulNodes: 0 } },
    ]);
    expect(events).toEqual([
      { runId, seq: 2, ts: '2026-12-09T12:00:00.001Z', kind: 'node.started', nodeId, attempt: 1 },
      { runId, seq: 3, ts: '2026-12-09T12:00:00.002Z', kind: 'node.finished', nodeId, attempt: 2, status: 'failed' },
      { runId, seq: 4, ts: '2026-12-09T12:00:00.003Z', kind: 'run.finished', status: 'failed' },
    ]);
    expect(computeRunMetrics(events, [])).toMatchObject({ passed: false, retries: 1, failureTypes: {} });
  });

  it('maps successful completion and defaults malformed attempts', () => {
    const events = fromW1BoardLines(runId, [
      { type: 'node_complete', nodeId: 'verify', timestamp: start, data: { attempts: '2', output: 'OK' } },
      { type: 'dag_complete', timestamp: start + 1, data: { totalNodes: 1, successfulNodes: 1 } },
    ]);
    expect(events[0]).toMatchObject({ seq: 1, kind: 'node.finished', status: 'passed', attempt: 1 });
    expect(events.filter(({ seq }) => seq > 0)).toEqual(events);
    expect(computeRunMetrics(events, [])).toMatchObject({ passed: true, retries: 0 });
  });
});

describe('W2 adapter', () => {
  it('stably orders entries, skips malformed data, and passes usage to pricing and metrics', () => {
    const nodeId = 'verify';
    const model = 'model-verifier';
    const usage = { promptTokens: 100, completionTokens: 10, cachedTokens: 60, totalTokens: 110 };
    const uncached = { promptTokens: 20, completionTokens: 5, totalTokens: 25 };
    const priceUsd = vi.fn((_model: string, counts: W2Usage) => counts.totalTokens / 1000);
    const entry = (offset: number, type: W2StreamEvent['type'], data: unknown): W2TranscriptEntry => ({
      agentId: nodeId,
      timestamp: start + offset,
      event: { type, timestamp: start, data },
    });
    const chunks = fromW2Transcript(runId, [
      entry(4, 'usage', usage),
      entry(0, 'token', { token: 'Checking', index: 0 }),
      entry(1, 'usage', { ...usage, cachedTokens: '60' }),
      entry(2, 'tool_call', { name: 'test', id: 'call-1', arguments: { target: 'unit' } }),
      entry(2, 'check_result', { passed: false, output: 'One test failed' }),
      entry(5, 'error', { message: 'Check failed', code: 'CHECK_FAILED' }),
      entry(4, 'usage', uncached),
    ], priceUsd, model);

    const base = { runId, nodeId };
    expect(chunks).toEqual([
      { ...base, seq: 1, ts: '2026-12-09T12:00:00.000Z', type: 'text', text: 'Checking' },
      { ...base, seq: 3, ts: '2026-12-09T12:00:00.002Z', type: 'tool_call', name: 'test', input: '{"target":"unit"}' },
      { ...base, seq: 4, ts: '2026-12-09T12:00:00.002Z', type: 'tool_result', name: 'check', output: 'One test failed', isError: true },
      {
        ...base, seq: 5, ts: '2026-12-09T12:00:00.004Z', type: 'usage', model,
        inputTokens: 100, cachedInputTokens: 60, outputTokens: 10, costUsd: 0.11,
      },
      {
        ...base, seq: 6, ts: '2026-12-09T12:00:00.004Z', type: 'usage', model,
        inputTokens: 20, cachedInputTokens: 0, outputTokens: 5, costUsd: 0.025,
      },
      { ...base, seq: 7, ts: '2026-12-09T12:00:00.005Z', type: 'done', status: 'error', error: 'Check failed' },
    ]);
    expect(chunks.filter(({ seq }) => seq > 0)).toEqual(chunks);
    expect(priceUsd.mock.calls).toEqual([[model, usage], [model, uncached]]);
    const metrics = computeRunMetrics([], chunks);
    expect(metrics.cacheHitRate).toBe(0.5);
    expect(metrics.costUsd).toBeCloseTo(0.135);
  });
});
