/**
 * Firestore adapter for the spend ledger. Tests use MemorySpendDb and never call this.
 * Documents:
 *   spend/{YYYY-MM}
 *   spend/{YYYY-MM}/calls/{callId}
 */

import { DocumentSpendLedger, type SpendDb, type SpendDoc, type SpendTransaction } from './spend-ledger.js';

interface FirestoreDocRef {
  path: string;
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

interface FirestoreDatabase {
  doc(path: string): FirestoreDocRef;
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

class FirestoreSpendDb implements SpendDb {
  constructor(private readonly db: FirestoreDatabase) {}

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
