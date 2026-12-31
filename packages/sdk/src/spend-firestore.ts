/**
 * Firestore adapter for the spend ledger. Tests use MemorySpendDb and never call this.
 * Documents:
 *   spend/{YYYY-MM}
 *   spend/{YYYY-MM}/calls/{callId}
 */

import { DocumentSpendLedger, type SpendDb, type SpendDoc, type SpendTransaction } from './spend-ledger.js';

interface FirestoreDocRef {
  path: string;
  id?: string;
}

interface FirestoreSnapshot {
  exists: boolean;
  data(): unknown;
}

interface FirestoreTransaction {
  get(ref: FirestoreDocRef): Promise<FirestoreSnapshot>;
  set(ref: FirestoreDocRef, data: Record<string, unknown>): unknown;
  delete(ref: FirestoreDocRef): unknown;
}

interface FirestoreCollectionRef {
  listDocuments?(): Promise<FirestoreDocRef[]>;
  get?(): Promise<{ docs: Array<{ id?: string; ref?: FirestoreDocRef }> }>;
}

interface FirestoreDatabase {
  doc(path: string): FirestoreDocRef;
  collection?(path: string): FirestoreCollectionRef;
  runTransaction<T>(fn: (tx: FirestoreTransaction) => Promise<T>): Promise<T>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    out[key] = entry;
  }
  return out;
}

function isFirestoreDatabase(value: unknown): value is FirestoreDatabase {
  if (!isRecord(value)) return false;
  return typeof value['doc'] === 'function' && typeof value['runTransaction'] === 'function';
}

export class FirestoreSpendDb implements SpendDb {
  constructor(private readonly db: FirestoreDatabase) {}

  /**
   * Enumerate the call ids stored under `spend/{month}/calls`, so reconcile
   * can find reservations left `usageUnknown` in production.
   */
  async listCallIds(month: string): Promise<string[]> {
    if (this.db.collection === undefined) {
      throw new Error('Firestore client is missing collection(): cannot list spend call ids');
    }
    const collection = this.db.collection(`spend/${month}/calls`);
    const ids: string[] = [];
    if (collection.listDocuments !== undefined) {
      for (const ref of await collection.listDocuments()) {
        const id = ref.id ?? ref.path.slice(ref.path.lastIndexOf('/') + 1);
        if (id.length > 0) ids.push(id);
      }
    } else if (collection.get !== undefined) {
      const snapshot = await collection.get();
      for (const doc of snapshot.docs) {
        const id = doc.id ?? doc.ref?.id ?? doc.ref?.path.slice(doc.ref.path.lastIndexOf('/') + 1);
        if (id !== undefined && id.length > 0) ids.push(id);
      }
    } else {
      throw new Error(
        'Firestore collection spend/{month}/calls supports neither listDocuments() nor get()',
      );
    }
    return ids.sort();
  }

  async transaction<T>(fn: (tx: SpendTransaction) => Promise<T>): Promise<T> {
    return this.db.runTransaction(async (tx): Promise<T> => {
      const adapter: SpendTransaction = {
        get: async (path: string): Promise<SpendDoc> => {
          const snap = await tx.get(this.db.doc(path));
          const data = snap.exists ? asRecord(snap.data()) : undefined;
          return {
            exists: snap.exists,
            data: () => data,
          };
        },
        set: (path: string, data: Record<string, unknown>): void => {
          tx.set(this.db.doc(path), data);
        },
        delete: (path: string): void => {
          tx.delete(this.db.doc(path));
        },
      };
      return fn(adapter);
    });
  }
}

export async function createFirestoreSpendLedger(): Promise<DocumentSpendLedger> {
  const imported: unknown = await import('@google-cloud/firestore');
  if (!isRecord(imported) || typeof imported['Firestore'] !== 'function') {
    throw new Error('Could not load @google-cloud/firestore');
  }
  const Ctor = imported['Firestore'] as new () => unknown;
  const client: unknown = new Ctor();
  if (!isFirestoreDatabase(client)) {
    throw new Error('@google-cloud/firestore client is missing doc or runTransaction');
  }
  return new DocumentSpendLedger(new FirestoreSpendDb(client));
}

/**
 * Build a ledger over an already-constructed Firestore-like client (tests).
 * The client must expose `doc`, `runTransaction` and `collection`.
 */
export function createFirestoreSpendLedgerFromClient(client: unknown): DocumentSpendLedger {
  if (!isFirestoreDatabase(client)) {
    throw new Error('Firestore client is missing doc or runTransaction');
  }
  return new DocumentSpendLedger(new FirestoreSpendDb(client));
}
