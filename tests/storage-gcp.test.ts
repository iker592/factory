import { describe, expect, it } from 'vitest';
import {
  CloudStorageTranscriptStore,
  FirestoreEventSink,
  FirestoreRunStore,
} from '../packages/sdk/src/storage-gcp.js';
import type { BoardEvent } from '../packages/sdk/src/storage.js';

type DocData = Record<string, unknown>;

interface FirestoreDocLike {
  set(data: unknown, options?: { merge?: boolean }): Promise<void>;
  get(): Promise<{ exists: boolean; data: () => unknown }>;
}

interface FirestoreQueryLike {
  where(field: string, op: string, value: unknown): FirestoreQueryLike;
  orderBy(field: string): FirestoreQueryLike;
  get(): Promise<{ docs: Array<{ data: () => unknown }> }>;
}

interface FirestoreCollectionLike {
  doc(id: string): FirestoreDocLike;
  where(field: string, op: string, value: unknown): FirestoreQueryLike;
  orderBy(field: string): FirestoreQueryLike;
}

interface FirestoreLike {
  collection(path: string): FirestoreCollectionLike;
}

interface StorageFileLike {
  save(data: string | Buffer): Promise<void>;
  download(): Promise<[Buffer]>;
}

interface StorageBucketLike {
  file(path: string): StorageFileLike;
}

class FakeFirestoreDoc implements FirestoreDocLike {
  constructor(
    private readonly store: Map<string, DocData>,
    private readonly path: string,
  ) {}

  set(data: unknown, _options?: { merge?: boolean }): Promise<void> {
    const existing = this.store.get(this.path) ?? {};
    this.store.set(this.path, { ...existing, ...(data as DocData) });
    return Promise.resolve();
  }

  get(): Promise<{ exists: boolean; data: () => unknown }> {
    const data = this.store.get(this.path);
    return Promise.resolve({
      exists: data !== undefined,
      data: (): unknown => data,
    });
  }
}

class FakeFirestoreQuery implements FirestoreQueryLike {
  constructor(
    private readonly store: Map<string, DocData>,
    private readonly collectionPath: string,
    private readonly filters: Array<{ field: string; op: string; value: unknown }> = [],
  ) {}

  where(field: string, op: string, value: unknown): FakeFirestoreQuery {
    return new FakeFirestoreQuery(this.store, this.collectionPath, [...this.filters, { field, op, value }]);
  }

  orderBy(_field: string): FakeFirestoreQuery {
    return this;
  }

  get(): Promise<{ docs: Array<{ data: () => unknown }> }> {
    const prefix = `${this.collectionPath}/`;
    const docs = [...this.store.entries()]
      .filter(([path]) => path.startsWith(prefix))
      .map(([, data]) => data)
      .filter(data => this.filters.every(f => {
        const value = data[f.field];
        if (f.op === '>=') return typeof value === 'number' && typeof f.value === 'number' && value >= f.value;
        return value === f.value;
      }))
      .sort((a, b) => Number(a['seq'] ?? 0) - Number(b['seq'] ?? 0))
      .map(data => ({ data: (): unknown => data }));
    return Promise.resolve({ docs });
  }
}

class FakeFirestoreCollection implements FirestoreCollectionLike {
  constructor(
    private readonly store: Map<string, DocData>,
    private readonly path: string,
  ) {}

  doc(id: string): FakeFirestoreDoc {
    return new FakeFirestoreDoc(this.store, `${this.path}/${id}`);
  }

  where(field: string, op: string, value: unknown): FakeFirestoreQuery {
    return new FakeFirestoreQuery(this.store, this.path).where(field, op, value);
  }

  orderBy(field: string): FakeFirestoreQuery {
    return new FakeFirestoreQuery(this.store, this.path).orderBy(field);
  }
}

class FakeFirestore implements FirestoreLike {
  readonly store = new Map<string, DocData>();

  collection(path: string): FakeFirestoreCollection {
    return new FakeFirestoreCollection(this.store, path);
  }
}

class FakeStorageFile implements StorageFileLike {
  constructor(
    private readonly objects: Map<string, string>,
    private readonly path: string,
  ) {}

  save(data: string | Buffer): Promise<void> {
    this.objects.set(this.path, typeof data === 'string' ? data : data.toString('utf-8'));
    return Promise.resolve();
  }

  download(): Promise<[Buffer]> {
    const content = this.objects.get(this.path);
    if (content === undefined) {
      return Promise.reject(new Error('not found'));
    }
    return Promise.resolve([Buffer.from(content, 'utf-8')]);
  }
}

class FakeBucket implements StorageBucketLike {
  readonly objects = new Map<string, string>();

  file(path: string): FakeStorageFile {
    return new FakeStorageFile(this.objects, path);
  }
}

describe('FirestoreEventSink', () => {
  it('writes board events at runs/{runId}/events/{seq}', async () => {
    const db = new FakeFirestore();
    const sink = new FirestoreEventSink(db);
    const event: BoardEvent = {
      runId: 'run-1',
      seq: 3,
      ts: '2026-12-22T00:00:00.000Z',
      kind: 'dag_start',
      data: { totalNodes: 1 },
    };
    await sink.append(event);
    expect(db.store.get('runs/run-1/events/3')).toEqual(event);

    const read = await sink.read('run-1', 0);
    expect(read).toEqual([event]);
  });
});

describe('FirestoreRunStore', () => {
  it('upserts runs/{runId} summary documents', async () => {
    const db = new FakeFirestore();
    const runs = new FirestoreRunStore(db);
    await runs.upsertRun('run-1', {
      title: 'ticket-1',
      repo: 'iker592/factory',
      status: 'running',
      createdAt: '2026-12-22T00:00:00.000Z',
      ticketId: 'ticket-1',
    });
    expect(db.store.get('runs/run-1')).toMatchObject({
      status: 'running',
      ticketId: 'ticket-1',
    });

    await runs.upsertRun('run-1', {
      title: 'ticket-1',
      repo: 'iker592/factory',
      status: 'passed',
      createdAt: '2026-12-22T00:00:00.000Z',
      finishedAt: '2026-12-22T00:01:00.000Z',
      ticketId: 'ticket-1',
    });
    expect(db.store.get('runs/run-1')).toMatchObject({
      status: 'passed',
      finishedAt: '2026-12-22T00:01:00.000Z',
    });
  });
});

describe('CloudStorageTranscriptStore', () => {
  it('uploads results under runs/{runId}/{nodeId}/result.json', async () => {
    const bucket = new FakeBucket();
    const store = new CloudStorageTranscriptStore(bucket);
    await store.putResult('run-1', 'builder', { status: 'success', output: 'ok' });
    expect(bucket.objects.get('runs/run-1/builder/result.json')).toContain('"status": "success"');
    const result = await store.getResult('run-1', 'builder');
    expect(result).toEqual({ status: 'success', output: 'ok' });
  });
});
