/**
 * Firestore implementation of FactoryDataSource.
 * Reads board events from Firestore runs/{runId}/events/{seq}
 * and transcripts from Cloud Storage.
 */

import type { BoardEvent, DagSpec, StreamChunk } from '@factory/observability';
import type { FactoryDataSource, RunSummary } from './data-source.js';

// Type-only interfaces to avoid requiring at build time
interface FirestoreDoc {
  id: string;
  data(): unknown;
}

interface FirestoreQuery {
  orderBy(field: string, direction?: 'asc' | 'desc'): FirestoreQuery;
  where(field: string, op: string, value: unknown): FirestoreQuery;
  limit(count: number): FirestoreQuery;
  get(): Promise<{ docs: FirestoreDoc[] }>;
}

interface FirestoreCollection {
  doc(id: string): {
    get(): Promise<{ exists: boolean; data(): unknown }>;
  };
  where(field: string, op: string, value: unknown): FirestoreQuery;
  orderBy(field: string, direction?: 'asc' | 'desc'): FirestoreQuery;
  limit(count: number): FirestoreQuery;
}

interface Firestore {
  collection(path: string): FirestoreCollection;
  collectionGroup(id: string): FirestoreQuery;
}

interface StorageFile {
  download(): Promise<[Buffer]>;
}

interface StorageBucket {
  file(path: string): StorageFile;
}

export class FirestoreDataSource implements FactoryDataSource {
  constructor(
    private readonly db: Firestore,
    private readonly bucket: StorageBucket,
  ) {}

  async listRuns(): Promise<RunSummary[]> {
    // Query run summary documents (created by the executor)
    const snapshot = await this.db
      .collection('runs')
      .orderBy('createdAt', 'desc')
      .limit(50)
      .get();
    
    return snapshot.docs.map(doc => {
      const data = doc.data() as {
        title?: string;
        repo?: string;
        status?: RunSummary['status'];
        traceId?: string;
      };
      return {
        id: doc.id,
        title: data.title ?? 'Untitled',
        repo: data.repo ?? 'unknown',
        status: data.status ?? 'running',
        ...(typeof data.traceId === 'string' && data.traceId.length > 0
          ? { traceId: data.traceId }
          : {}),
      };
    });
  }

  async getRun(runId: string): Promise<{ events: BoardEvent[]; dag: DagSpec | null; traceId?: string } | null> {
    const events = await this.getBoardEvents(runId);
    if (events.length === 0) return null;
    
    // Extract DAG from dag.submitted event
    const dagEvent = events.find(e => e.kind === 'dag.submitted');
    const dag = dagEvent && 'dag' in dagEvent ? dagEvent.dag : null;
    const traceId = await this.getRunTraceId(runId);
    
    return { events, dag: dag !== null ? dag : null, ...(traceId !== undefined ? { traceId } : {}) };
  }

  /** Read the trace id persisted on runs/{runId} (best-effort, never throws). */
  private async getRunTraceId(runId: string): Promise<string | undefined> {
    try {
      const snapshot = await this.db.collection('runs').doc(runId).get();
      if (!snapshot.exists) return undefined;
      const data = snapshot.data() as { traceId?: unknown } | null;
      return typeof data?.traceId === 'string' && data.traceId.length > 0 ? data.traceId : undefined;
    } catch {
      return undefined;
    }
  }

  async getNodeStream(runId: string, nodeId: string, afterSeq = 0): Promise<StreamChunk[]> {
    // Read transcript chunks from Cloud Storage
    try {
      const path = `runs/${runId}/${nodeId}/chunks.jsonl`;
      const [content] = await this.bucket.file(path).download();
      const chunks = content
        .toString('utf-8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line) as StreamChunk)
        .filter(chunk => chunk.seq > afterSeq);
      return chunks;
    } catch {
      return [];
    }
  }

  async getBoardEvents(runId: string, afterSeq = 0): Promise<BoardEvent[]> {
    const snapshot = await this.db
      .collection(`runs/${runId}/events`)
      .where('seq', '>', afterSeq)
      .orderBy('seq')
      .get();
    
    return snapshot.docs.map(doc => doc.data() as BoardEvent);
  }
}

/**
 * Create Firestore data source from environment (for server-side use).
 */
export async function createFirestoreDataSource(): Promise<FactoryDataSource> {
  const { Firestore } = await import('@google-cloud/firestore');
  const { Storage } = await import('@google-cloud/storage');
  
  const db = new Firestore();
  const storage = new Storage();
  const bucketName = process.env.GCS_BUCKET ?? 'iker-factory-transcripts';
  const bucket = storage.bucket(bucketName);
  
  // Type assertions needed to bridge between Google Cloud SDK types and our interfaces
  /* eslint-disable @typescript-eslint/no-unnecessary-type-assertion */
  return new FirestoreDataSource(db as unknown as Firestore, bucket as unknown as StorageBucket);
  /* eslint-enable @typescript-eslint/no-unnecessary-type-assertion */
}
