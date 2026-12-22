import type { BoardEvent, StreamChunk } from './contracts.js';

export interface RunMetrics {
  runId: string;
  status: 'running' | 'passed' | 'failed' | 'killed';
  passed: boolean | null;
  retries: number;
  failureTypes: Record<string, number>;
  costUsd: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheHitRate: number;
  durationMs: number;
}

export interface FactoryMetrics {
  totalRuns: number;
  finishedRuns: number;
  passRate: number;
  meanRetries: number;
  failureTypes: Record<string, number>;
  costUsd: number;
  cacheHitRate: number;
}

export function computeRunMetrics(
  events: readonly BoardEvent[],
  chunks: readonly StreamChunk[],
): RunMetrics {
  const ordered = [...events].sort((a, b) => a.seq - b.seq);
  const first = ordered[0];
  const last = ordered.at(-1);
  const attempts = new Map<string, number>();
  const failures = new Map<string, number>();
  let status: RunMetrics['status'] = 'running';

  for (const event of ordered) {
    switch (event.kind) {
      case 'node.started':
      case 'node.finished':
        attempts.set(event.nodeId, Math.max(attempts.get(event.nodeId) ?? 1, event.attempt));
        break;
      case 'node.check':
        if (!event.passed) {
          const type = event.failureType ?? 'unknown';
          failures.set(type, (failures.get(type) ?? 0) + 1);
        }
        break;
      case 'run.finished':
        status = event.status;
        break;
    }
  }

  let costUsd = 0;
  let inputTokens = 0;
  let cachedInputTokens = 0;
  for (const chunk of chunks) {
    if (chunk.type === 'usage') {
      costUsd += chunk.costUsd;
      inputTokens += chunk.inputTokens;
      cachedInputTokens += chunk.cachedInputTokens;
    }
  }

  return {
    runId: first?.runId ?? chunks[0]?.runId ?? '',
    status,
    passed: status === 'running' ? null : status === 'passed',
    retries: [...attempts.values()].reduce((sum, attempt) => sum + attempt - 1, 0),
    failureTypes: Object.fromEntries(failures),
    costUsd,
    inputTokens,
    cachedInputTokens,
    cacheHitRate: inputTokens === 0 ? 0 : cachedInputTokens / inputTokens,
    durationMs: first && last ? Date.parse(last.ts) - Date.parse(first.ts) : 0,
  };
}

export function aggregateMetrics(runs: readonly RunMetrics[]): FactoryMetrics {
  const failures = new Map<string, number>();
  let finishedRuns = 0;
  let passedRuns = 0;
  let retries = 0;
  let costUsd = 0;
  let inputTokens = 0;
  let cachedInputTokens = 0;

  for (const run of runs) {
    if (run.passed !== null) finishedRuns++;
    if (run.passed) passedRuns++;
    retries += run.retries;
    costUsd += run.costUsd;
    inputTokens += run.inputTokens;
    cachedInputTokens += run.cachedInputTokens;
    for (const [type, count] of Object.entries(run.failureTypes)) {
      failures.set(type, (failures.get(type) ?? 0) + count);
    }
  }

  return {
    totalRuns: runs.length,
    finishedRuns,
    passRate: finishedRuns === 0 ? 0 : passedRuns / finishedRuns,
    meanRetries: runs.length === 0 ? 0 : retries / runs.length,
    failureTypes: Object.fromEntries(failures),
    costUsd,
    cacheHitRate: inputTokens === 0 ? 0 : cachedInputTokens / inputTokens,
  };
}
