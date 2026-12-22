import type { BoardEvent, DagSpec, RunMetrics, StreamChunk } from '@factory/observability';

export interface RunSummary {
  id: string;
  title: string;
  repo: string;
  status: RunMetrics['status'];
}

export interface FactoryDataSource {
  listRuns(): Promise<RunSummary[]>;
  getRun(runId: string): Promise<{ events: BoardEvent[]; dag: DagSpec | null } | null>;
  getNodeStream(runId: string, nodeId: string, afterSeq?: number): Promise<StreamChunk[]>;
  getBoardEvents(runId: string, afterSeq?: number): Promise<BoardEvent[]>;
}
