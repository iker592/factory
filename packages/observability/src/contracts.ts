// BoardEvent and StreamChunk are W4's assumed adapters for the W1/W2 schemas
// (see issue #2). Swap them when W1 and W2 publish their schemas.

export type Role = 'coordinator' | 'builder' | 'verifier' | 'reviewer';

export interface DagNode {
  id: string;
  role: Role;
  model: string;
  fileScope?: string[];
}

export interface DagSpec {
  runId: string;
  nodes: DagNode[];
  edges: { from: string; to: string }[];
}

interface EventBase { runId: string; seq: number; ts: string }

export type BoardEvent = EventBase & (
  | { kind: 'run.queued'; requestId: string; repo: string; title: string }
  | { kind: 'dag.submitted'; dag: DagSpec }
  | { kind: 'dag.rejected'; reasons: string[] }
  | { kind: 'node.started'; nodeId: string; attempt: number }
  | { kind: 'node.message'; nodeId: string; to?: string; text: string }
  | { kind: 'node.check'; nodeId: string; check: string; passed: boolean; failureType?: string }
  | { kind: 'node.finished'; nodeId: string; status: 'passed' | 'failed' | 'skipped'; attempt: number }
  | { kind: 'run.finished'; status: 'passed' | 'failed' | 'killed'; prUrl?: string }
);

interface ChunkBase { runId: string; nodeId: string; seq: number; ts: string }

export type StreamChunk = ChunkBase & (
  | { type: 'text'; text: string }
  | { type: 'tool_call'; name: string; input: string }
  | { type: 'tool_result'; name: string; output: string; isError: boolean }
  | { type: 'usage'; model: string; inputTokens: number; cachedInputTokens: number; outputTokens: number; costUsd: number }
  | { type: 'done'; status: 'ok' | 'error'; error?: string }
);

export interface Alert {
  id: string;
  kind: 'pass_rate_drop' | 'failure_spike' | 'budget' | 'regression';
  severity: 'warn' | 'critical';
  fingerprint: string;
  sourceRunId: string;
  hop: number;
  message: string;
  revertOf?: { repo: string; prUrl: string; mergeSha: string };
}

export interface QueueItem {
  id: string;
  source: 'request' | 'alert' | 'revert';
  repo: string;
  title: string;
  body: string;
  hop: number;
  parentId?: string;
  fingerprint: string;
  estCostUsd: number;
  createdAt: string;
}
