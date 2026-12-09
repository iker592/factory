import { describe, expect, it } from 'vitest';
import { aggregateMetrics, computeRunMetrics } from '../../packages/observability/src/index.js';
import type { BoardEvent, StreamChunk } from '../../packages/observability/src/index.js';

const base = { runId: 'passing', ts: '2026-12-09T12:00:00Z' };
const passingEvents: BoardEvent[] = [
  { ...base, seq: 1, kind: 'node.started', nodeId: 'builder', attempt: 1 },
  { ...base, seq: 2, kind: 'node.finished', nodeId: 'builder', attempt: 1, status: 'failed' },
  { ...base, seq: 3, kind: 'node.started', nodeId: 'builder', attempt: 2 },
  { ...base, seq: 4, kind: 'node.finished', nodeId: 'builder', attempt: 2, status: 'passed' },
  { ...base, seq: 5, kind: 'run.finished', status: 'passed', ts: '2026-12-09T12:00:03Z' },
];

const failed = { ...base, runId: 'failing', nodeId: 'builder' };
const failedEvents: BoardEvent[] = [
  { ...failed, seq: 1, kind: 'node.check', check: 'tsc', passed: false, failureType: 'typecheck' },
  { ...failed, seq: 2, kind: 'node.check', check: 'tsc', passed: false, failureType: 'typecheck' },
  { ...failed, seq: 3, kind: 'node.check', check: 'lint', passed: false },
  { ...failed, seq: 4, kind: 'node.check', check: 'test', passed: true },
  { ...failed, seq: 5, kind: 'run.finished', status: 'failed' },
];

const usage = { ...base, nodeId: 'builder', type: 'usage', model: 'test', outputTokens: 5 } as const;
const chunks: StreamChunk[] = [
  { ...usage, seq: 1, inputTokens: 100, cachedInputTokens: 25, costUsd: 0.125 },
  { ...base, nodeId: 'builder', seq: 2, type: 'text', text: 'Done' },
  { ...usage, seq: 3, inputTokens: 300, cachedInputTokens: 175, costUsd: 0.375 },
];

describe('run metrics', () => {
  it('counts one retry and sums usage over a passing run', () => {
    expect(computeRunMetrics(passingEvents, chunks)).toEqual({
      runId: 'passing', status: 'passed', passed: true, retries: 1, failureTypes: {},
      costUsd: 0.5, inputTokens: 400, cachedInputTokens: 200, cacheHitRate: 0.5, durationMs: 3000,
    });
  });

  it('uses event sequence regardless of array order', () => {
    expect(computeRunMetrics([...passingEvents].reverse(), chunks))
      .toEqual(computeRunMetrics(passingEvents, chunks));
  });

  it('counts only failed checks and groups missing failure types as unknown', () => {
    expect(computeRunMetrics(failedEvents, [])).toMatchObject({
      status: 'failed', passed: false, failureTypes: { typecheck: 2, unknown: 1 }, cacheHitRate: 0,
    });
  });

  it('reports a running run with no result', () => {
    expect(computeRunMetrics(passingEvents.slice(0, 1), [])).toMatchObject({
      status: 'running', passed: null, retries: 0, durationMs: 0,
    });
  });

  it('aggregates finished results and weights cache hit rate by input tokens', () => {
    const failedUsage: StreamChunk = {
      ...usage, runId: 'failing', seq: 1, inputTokens: 100, cachedInputTokens: 0, costUsd: 0.25,
    };
    const runningCheck: BoardEvent = {
      ...base, runId: 'running', nodeId: 'builder', seq: 1,
      kind: 'node.check', check: 'tsc', passed: false, failureType: 'typecheck',
    };

    expect(aggregateMetrics([
      computeRunMetrics(passingEvents, chunks),
      computeRunMetrics(failedEvents, [failedUsage]),
      computeRunMetrics([runningCheck], []),
    ])).toEqual({
      totalRuns: 3, finishedRuns: 2, passRate: 0.5, meanRetries: 1 / 3,
      failureTypes: { typecheck: 3, unknown: 1 }, costUsd: 0.75, cacheHitRate: 0.4,
    });
    expect(aggregateMetrics([])).toMatchObject({ passRate: 0, meanRetries: 0, cacheHitRate: 0 });
  });
});
