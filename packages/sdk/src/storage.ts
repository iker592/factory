/**
 * Storage interfaces for events, transcripts and sandbox execution.
 * Implementations: JSONL (local/test), Firestore (GCP events), Cloud Storage (GCP transcripts).
 */

export interface BoardEvent {
  runId: string;
  seq: number;
  ts: string;
  kind: string;
  [key: string]: unknown;
}

export interface StreamChunk {
  runId: string;
  nodeId: string;
  seq: number;
  ts: string;
  type: string;
  [key: string]: unknown;
}

/**
 * EventSink: append-only event log for board events.
 * Appending the same (runId, seq) twice is idempotent (overwrites).
 */
export interface EventSink {
  append(event: BoardEvent): Promise<void>;
  read(runId: string, fromSeq?: number): Promise<BoardEvent[]>;
}

/**
 * TranscriptStore: put and get agent transcripts and results.
 */
export interface TranscriptStore {
  putChunk(chunk: StreamChunk): Promise<void>;
  getChunks(runId: string, nodeId: string): Promise<StreamChunk[]>;
  putResult(runId: string, nodeId: string, result: unknown): Promise<void>;
  getResult(runId: string, nodeId: string): Promise<unknown>;
}

/**
 * SandboxProvider: start, wait, cancel, fetch results from sandboxes.
 */
export interface SandboxExecution {
  id: string;
  status: 'starting' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  exitCode?: number;
}

export interface SandboxProvider {
  start(opts: {
    runId: string;
    nodeId: string;
    image: string;
    env: Record<string, string>;
    args: string[];
  }): Promise<string>; // returns execution id
  
  wait(executionId: string, timeoutMs: number): Promise<SandboxExecution>;
  cancel(executionId: string): Promise<void>;
}
