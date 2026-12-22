import type { BoardEvent, DagSpec, StreamChunk } from './contracts.js';

// Replace these structural mirrors with imports from @factory/sdk once PRs #3/#4 merge.
export interface W1DagSpec {
  nodes: {
    id: string;
    role: 'builder' | 'verifier' | 'reviewer';
    task: string;
    fileScope: string[];
    inputs: string[];
    budget: { maxAttempts: number; timeoutMs: number };
  }[];
  edges: { from: string; to: string }[];
  maxParallelism: number;
  totalBudgetCap: number;
}

export interface W1DagExecutionEvent {
  timestamp: number;
  type: 'node_start' | 'node_complete' | 'node_failed' | 'dag_start' | 'dag_complete' | 'dag_failed';
  nodeId?: string;
  data?: Record<string, unknown>;
}

export interface W2StreamEvent {
  type: 'token' | 'tool_call' | 'check_result' | 'usage' | 'error';
  timestamp: number;
  data: unknown;
}

export interface W2TranscriptEntry {
  agentId: string;
  timestamp: number;
  event: W2StreamEvent;
}

export interface W2Usage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens?: number;
  totalTokens: number;
}

export function fromW1Dag(
  runId: string,
  spec: W1DagSpec,
  modelForRole: (role: W1DagSpec['nodes'][number]['role']) => string,
): DagSpec {
  return {
    runId,
    nodes: spec.nodes.map(({ id, role, fileScope }) => ({
      id,
      role,
      model: modelForRole(role),
      fileScope: [...fileScope],
    })),
    edges: spec.edges.map(({ from, to }) => ({ from, to })),
  };
}

export function fromW1BoardLines(runId: string, events: readonly W1DagExecutionEvent[]): BoardEvent[] {
  return events.flatMap<BoardEvent>(({ timestamp, type, nodeId, data }, index) => {
    if (type === 'dag_start') return [];
    const base = { runId, seq: index + 1, ts: new Date(timestamp).toISOString() };

    switch (type) {
      case 'dag_complete':
      case 'dag_failed':
        return { ...base, kind: 'run.finished', status: type === 'dag_complete' ? 'passed' : 'failed' };
      case 'node_start':
        if (typeof nodeId !== 'string') return [];
        return { ...base, kind: 'node.started', nodeId, attempt: 1 };
      case 'node_complete':
      case 'node_failed': {
        if (typeof nodeId !== 'string') return [];
        const attempts = data?.attempts;
        const attempt = typeof attempts === 'number' && Number.isInteger(attempts) && attempts >= 1
          ? attempts : 1;
        return {
          ...base, kind: 'node.finished', nodeId, attempt,
          status: type === 'node_complete' ? 'passed' : 'failed',
        };
      }
    }
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

export function fromW2Transcript(
  runId: string,
  entries: readonly W2TranscriptEntry[],
  priceUsd: (model: string, usage: W2Usage) => number,
  model: string,
): StreamChunk[] {
  return [...entries].sort((a, b) => a.timestamp - b.timestamp)
    .flatMap<StreamChunk>(({ agentId, timestamp, event: { type, data } }, index) => {
      if (!isRecord(data)) return [];
      const base = { runId, nodeId: agentId, seq: index + 1, ts: new Date(timestamp).toISOString() };

      switch (type) {
        case 'token':
          if (typeof data.token !== 'string' || !isCount(data.index)) return [];
          return { ...base, type: 'text', text: data.token };
        case 'tool_call': {
          const { name, arguments: args, id } = data;
          if (typeof name !== 'string' || !isRecord(args) || typeof id !== 'string') return [];
          try {
            const input = JSON.stringify(args);
            return typeof input === 'string' ? { ...base, type, name, input } : [];
          } catch {
            return [];
          }
        }
        case 'check_result': {
          const { passed, output } = data;
          if (typeof passed !== 'boolean' || typeof output !== 'string') return [];
          return { ...base, type: 'tool_result', name: 'check', output, isError: !passed };
        }
        case 'usage': {
          const { promptTokens, completionTokens, cachedTokens, totalTokens } = data;
          if (!isCount(promptTokens) || !isCount(completionTokens) || !isCount(totalTokens)
            || (cachedTokens !== undefined && !isCount(cachedTokens))) return [];

          const usage: W2Usage = { promptTokens, completionTokens, totalTokens };
          if (cachedTokens !== undefined) usage.cachedTokens = cachedTokens;
          return {
            ...base, type, model, inputTokens: promptTokens, cachedInputTokens: cachedTokens ?? 0,
            outputTokens: completionTokens, costUsd: priceUsd(model, usage),
          };
        }
        case 'error':
          if (typeof data.message !== 'string' || (data.code !== undefined && typeof data.code !== 'string')) return [];
          return { ...base, type: 'done', status: 'error', error: data.message };
      }
    });
}
