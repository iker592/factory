/**
 * GCP Firestore and Cloud Storage implementation of storage interfaces.
 * Firestore: board events at runs/{runId}/events/{seq}
 * Cloud Storage: transcripts and results at runs/{runId}/{nodeId}/
 */

import type { BoardEvent, EventSink, StreamChunk, TranscriptStore } from './storage.js';

export type RunStatus = 'queued' | 'running' | 'passed' | 'failed' | 'killed';

export interface RunSummaryDoc {
  title: string;
  repo: string;
  status: RunStatus;
  createdAt: string;
  finishedAt?: string;
  ticketId?: string;
  /** 32-char lowercase hex trace id shared by every pod of the ticket run. */
  traceId?: string;
  /** cached input tokens / total input tokens across the run's model calls. */
  cacheHitRate?: number;
  /**
   * Why the run ended `failed` (e.g. the runner threw, the DAG left nodes
   * unsettled, or a startup sweep found a stale `running` run). A run must
   * never stay `running` once its runner is gone.
   */
  failureReason?: string;
}

/**
 * Writes the run summary document at runs/{runId}.
 * Partial patches merge (Firestore `{ merge: true }`); callers must not
 * rewrite `createdAt` on finish — only set it when the run starts.
 */
export interface RunStore {
  upsertRun(runId: string, data: Partial<RunSummaryDoc>): Promise<void>;
  /**
   * Enumerate every run still marked `status: 'running'`, so a startup sweep
   * can fail runs whose runner exited without finalizing them.
   *
   * Optional: many test doubles only implement `upsertRun`. When absent the
   * sweep is a no-op (it never guesses).
   */
  listRunningRuns?(): Promise<Array<{ runId: string; doc: Partial<RunSummaryDoc> }>>;
}

// Type-only imports to avoid requiring these at runtime
interface FirestoreDoc {
  set(data: unknown, options?: { merge?: boolean }): Promise<void>;
  get(): Promise<{ exists: boolean; data: () => unknown }>;
}

interface FirestoreCollection {
  doc(id: string): FirestoreDoc;
  where(field: string, op: string, value: unknown): FirestoreQuery;
  orderBy(field: string): FirestoreQuery;
}

interface FirestoreQuery {
  orderBy(field: string): FirestoreQuery;
  get(): Promise<{ docs: Array<{ id?: string; data: () => unknown }> }>;
}

interface Firestore {
  collection(path: string): FirestoreCollection;
}

interface StorageBucket {
  file(path: string): StorageFile;
}

interface StorageFile {
  save(data: string | Buffer): Promise<void>;
  download(): Promise<[Buffer]>;
}

export class FirestoreEventSink implements EventSink {
  constructor(private readonly db: Firestore) {}

  async append(event: BoardEvent): Promise<void> {
    const { runId, seq } = event;
    // Document id = seq, so appending the same seq twice overwrites (idempotent)
    const docRef = this.db
      .collection(`runs/${runId}/events`)
      .doc(seq.toString());
    await docRef.set(event);
  }

  async read(runId: string, fromSeq = 0): Promise<BoardEvent[]> {
    const snapshot = await this.db
      .collection(`runs/${runId}/events`)
      .where('seq', '>=', fromSeq)
      .orderBy('seq')
      .get();
    return snapshot.docs.map(doc => doc.data() as BoardEvent);
  }
}

export class FirestoreRunStore implements RunStore {
  constructor(private readonly db: Firestore) {}

  async upsertRun(runId: string, data: Partial<RunSummaryDoc>): Promise<void> {
    await this.db.collection('runs').doc(runId).set(data, { merge: true });
  }

  /**
   * Every run still marked `status: 'running'`, keyed by its document id
   * (`runs/{runId}`). Used by the startup sweep so a run whose runner exited
   * without finalizing is never left `running` forever.
   */
  async listRunningRuns(): Promise<Array<{ runId: string; doc: Partial<RunSummaryDoc> }>> {
    const snapshot = await this.db
      .collection('runs')
      .where('status', '==', 'running')
      .get();
    const out: Array<{ runId: string; doc: Partial<RunSummaryDoc> }> = [];
    for (const doc of snapshot.docs) {
      const runId = doc.id;
      if (runId === undefined || runId.length === 0) continue;
      const data = doc.data();
      const summary: Partial<RunSummaryDoc> =
        typeof data === 'object' && data !== null ? data : {};
      out.push({ runId, doc: summary });
    }
    return out;
  }
}

export class CloudStorageTranscriptStore implements TranscriptStore {
  constructor(private readonly bucket: StorageBucket) {}

  private chunkPath(runId: string, nodeId: string): string {
    return `runs/${runId}/${nodeId}/chunks.jsonl`;
  }

  private resultPath(runId: string, nodeId: string): string {
    return `runs/${runId}/${nodeId}/result.json`;
  }

  async putChunk(chunk: StreamChunk): Promise<void> {
    const path = this.chunkPath(chunk.runId, chunk.nodeId);
    const file = this.bucket.file(path);
    // Append by reading, appending, writing back
    // For high-throughput, batch writes are more efficient
    let existing = '';
    try {
      const [content] = await file.download();
      existing = content.toString('utf-8');
    } catch {
      // File doesn't exist yet
    }
    const line = JSON.stringify(chunk) + '\n';
    await file.save(existing + line);
  }

  async getChunks(runId: string, nodeId: string): Promise<StreamChunk[]> {
    try {
      const [content] = await this.bucket.file(this.chunkPath(runId, nodeId)).download();
      return content.toString('utf-8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line) as StreamChunk);
    } catch {
      return [];
    }
  }

  async putResult(runId: string, nodeId: string, result: unknown): Promise<void> {
    const path = this.resultPath(runId, nodeId);
    await this.bucket.file(path).save(JSON.stringify(result, null, 2));
  }

  async getResult(runId: string, nodeId: string): Promise<unknown> {
    try {
      const [content] = await this.bucket.file(this.resultPath(runId, nodeId)).download();
      return JSON.parse(content.toString('utf-8')) as unknown;
    } catch {
      return null;
    }
  }
}

/**
 * Factory functions that create GCP storage from environment.
 * In Cloud Run, default credentials are automatically available.
 */
export async function createFirestoreEventSink(): Promise<EventSink> {
  // Dynamic import to avoid requiring @google-cloud/firestore in tests
  const { Firestore } = await import('@google-cloud/firestore');
  const db = new Firestore();
  return new FirestoreEventSink(db as unknown as Firestore);
}

export async function createFirestoreRunStore(): Promise<RunStore> {
  const { Firestore } = await import('@google-cloud/firestore');
  const db = new Firestore();
  return new FirestoreRunStore(db as unknown as Firestore);
}

/** Shared Firestore client for run summary + board events. */
export async function createFirestoreRunPersistence(): Promise<{
  eventSink: EventSink;
  runStore: RunStore;
}> {
  const { Firestore } = await import('@google-cloud/firestore');
  const db = new Firestore() as unknown as Firestore;
  return {
    eventSink: new FirestoreEventSink(db),
    runStore: new FirestoreRunStore(db),
  };
}

export async function createCloudStorageTranscriptStore(): Promise<TranscriptStore> {
  // Dynamic import to avoid requiring @google-cloud/storage in tests
  const { Storage } = await import('@google-cloud/storage');
  const storage = new Storage();
  const bucketName = process.env.GCS_BUCKET || 'iker-factory-transcripts';
  const bucket = storage.bucket(bucketName);
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
  return new CloudStorageTranscriptStore(bucket as unknown as StorageBucket);
}
