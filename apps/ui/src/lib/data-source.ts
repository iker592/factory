import type { BoardEvent, DagSpec, RunMetrics, StreamChunk } from '@factory/observability';

export interface RunSummary {
  id: string;
  title: string;
  repo: string;
  status: RunMetrics['status'];
  /** 32-char lowercase hex Cloud Trace id for this run, when known. */
  traceId?: string;
}

export interface FactoryDataSource {
  listRuns(): Promise<RunSummary[]>;
  getRun(runId: string): Promise<{ events: BoardEvent[]; dag: DagSpec | null; traceId?: string } | null>;
  getNodeStream(runId: string, nodeId: string, afterSeq?: number): Promise<StreamChunk[]>;
  getBoardEvents(runId: string, afterSeq?: number): Promise<BoardEvent[]>;
}
