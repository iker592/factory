/**
 * Month-to-date Hugging Face spend.
 * Document layout (Firestore and the in-memory fake):
 *   spend/{YYYY-MM}                         totalUsd, updatedAt
 *   spend/{YYYY-MM}/calls/{callId}          one model call, idempotent by id
 * totalUsd includes settled costs and outstanding reservations.
 */

/**
 * Where a recorded cost came from.
 * - `hf_billed`: the HF router response carried a cost (`usage.cost`).
 * - `computed`: tokens times the pinned price table.
 * A computed cost is NEVER labelled `hf_billed`.
 */
export type CostSource = 'hf_billed' | 'computed';

/** Cost source label for one model call inside a pod. */
export interface CallCostLabel {
  costSource: CostSource;
  /** Router-reported cost for this call, when present. */
  hfCostUsd?: number;
}

export interface SpendDoc {
  exists: boolean;
  data(): Record<string, unknown> | undefined;
}

export interface SpendTransaction {
  get(path: string): Promise<SpendDoc>;
  set(path: string, data: Record<string, unknown>): void;
  delete(path: string): void;
}

export interface SpendDb {
  transaction<T>(fn: (tx: SpendTransaction) => Promise<T>): Promise<T>;
}

export function spendMonthPath(month: string): string {
  return `spend/${month}`;
}

export function spendCallPath(month: string, callId: string): string {
  return `spend/${month}/calls/${callId}`;
}

export interface ReservedCall {
  ok: true;
  totalUsd: number;
  reservedUsd: number;
}

export interface DeniedCall {
  ok: false;
  totalUsd: number;
}

export type PodCapReservation =
  | { ok: true; maxCostUsd: number; totalUsd: number; reservedUsd: number }
  | { ok: false; totalUsd: number; remainingUsd: number };

export interface SettledCall {
  totalUsd: number;
  duplicate: boolean;
  costUsd: number;
}

function readNumber(data: Record<string, unknown> | undefined, key: string): number {
  if (!data) return 0;
  const value = data[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return value;
}

function readState(data: Record<string, unknown> | undefined): string {
  if (!data) return '';
  const value = data['state'];
  return typeof value === 'string' ? value : '';
}

export class DocumentSpendLedger {
  constructor(private readonly db: SpendDb) {}

  async monthTotal(month: string): Promise<number> {
    return this.db.transaction(async (tx): Promise<number> => {
      const snap = await tx.get(spendMonthPath(month));
      return readNumber(snap.data(), 'totalUsd');
    });
  }

  async reserveWithinCap(input: {
    month: string;
    callId: string;
    estimateUsd: number;
    capUsd: number;
    updatedAt: string;
    model: string;
    runId: string;
  }): Promise<ReservedCall | DeniedCall> {
    return this.db.transaction(async (tx): Promise<ReservedCall | DeniedCall> => {
      const monthPath = spendMonthPath(input.month);
      const callPath = spendCallPath(input.month, input.callId);
      const monthSnap = await tx.get(monthPath);
      const callSnap = await tx.get(callPath);
      const totalUsd = readNumber(monthSnap.data(), 'totalUsd');
      if (callSnap.exists && readState(callSnap.data()) === 'reserved') {
        return { ok: true, totalUsd, reservedUsd: readNumber(callSnap.data(), 'reservedUsd') };
      }
      if (callSnap.exists && readState(callSnap.data()) === 'settled') {
        return { ok: true, totalUsd, reservedUsd: 0 };
      }
      // Ticket admission holds admit:{runId}. The first real call takes that hold
      // in this same transaction so the estimate is not added twice.
      const admitPath = spendCallPath(input.month, `admit:${input.runId}`);
      let held = 0;
      if (admitPath !== callPath) {
        const admitSnap = await tx.get(admitPath);
        if (readState(admitSnap.data()) === 'reserved') {
          held = readNumber(admitSnap.data(), 'reservedUsd');
        }
      }
      const delta = input.estimateUsd - held;
      if (totalUsd + delta > input.capUsd) {
        return { ok: false, totalUsd };
      }
      if (held > 0) tx.delete(admitPath);
      tx.set(callPath, {
        state: 'reserved',
        model: input.model,
        runId: input.runId,
        reservedUsd: input.estimateUsd,
        costUsd: 0,
        ts: input.updatedAt,
      });
      tx.set(monthPath, {
        totalUsd: totalUsd + delta,
        updatedAt: input.updatedAt,
      });
      return { ok: true, totalUsd: totalUsd + delta, reservedUsd: input.estimateUsd };
    });
  }

  /**
   * Reserve a per-pod cost limit for `callId` in one transaction.
   *
   * "What's left" = monthly cap - month-to-date spend - outstanding
   * reservations, EXCLUDING this call's own existing reservation (and the
   * ticket `admit:{runId}` hold, which the first real call takes over), so a
   * pod tops its reservation up to min(podCapUsd, what's left) instead of
   * double-counting itself.
   */
  async reservePodCap(input: {
    month: string;
    callId: string;
    capUsd: number;
    podCapUsd: number;
    updatedAt: string;
    model: string;
    runId: string;
  }): Promise<PodCapReservation> {
    return this.db.transaction(async (tx): Promise<PodCapReservation> => {
      const monthPath = spendMonthPath(input.month);
      const callPath = spendCallPath(input.month, input.callId);
      const monthSnap = await tx.get(monthPath);
      const callSnap = await tx.get(callPath);
      const totalUsd = readNumber(monthSnap.data(), 'totalUsd');
      const existing = callSnap.data();
      const state = readState(existing);
      if (state === 'settled') {
        return { ok: true, maxCostUsd: 0, totalUsd, reservedUsd: 0 };
      }
      const existingReserved = state === 'reserved' ? readNumber(existing, 'reservedUsd') : 0;
      const admitPath = spendCallPath(input.month, `admit:${input.runId}`);
      let held = 0;
      if (admitPath !== callPath) {
        const admitSnap = await tx.get(admitPath);
        if (readState(admitSnap.data()) === 'reserved') {
          held = readNumber(admitSnap.data(), 'reservedUsd');
        }
      }
      const remainingUsd = input.capUsd - (totalUsd - existingReserved - held);
      const maxCostUsd = Math.min(input.podCapUsd, remainingUsd);
      if (!(maxCostUsd > 0)) {
        return { ok: false, totalUsd, remainingUsd };
      }
      const delta = maxCostUsd - existingReserved - held;
      if (totalUsd + delta > input.capUsd) {
        return { ok: false, totalUsd, remainingUsd };
      }
      if (held > 0) tx.delete(admitPath);
      tx.set(callPath, {
        ...(existing ?? {}),
        state: 'reserved',
        model: input.model,
        runId: input.runId,
        reservedUsd: maxCostUsd,
        costUsd: 0,
        ts: input.updatedAt,
      });
      tx.set(monthPath, {
        totalUsd: totalUsd + delta,
        updatedAt: input.updatedAt,
      });
      return { ok: true, maxCostUsd, totalUsd: totalUsd + delta, reservedUsd: maxCostUsd };
    });
  }

  /**
   * Settle a pod's actual cost against its up-front reservation, releasing the
   * unused part. The call stays `reserved` so the per-call settle() that
   * follows still records the settled document and its model_call event.
   */
  async settleReservation(input: {
    month: string;
    callId: string;
    costUsd: number;
    costSource: CostSource;
    /** Cost reported by the HF router, when present. */
    hfCostUsd?: number;
    /** Per-call cost source labels for the pod, when known. */
    callCosts?: CallCostLabel[];
    updatedAt: string;
  }): Promise<void> {
    await this.db.transaction(async (tx): Promise<void> => {
      const monthPath = spendMonthPath(input.month);
      const callPath = spendCallPath(input.month, input.callId);
      const monthSnap = await tx.get(monthPath);
      const callSnap = await tx.get(callPath);
      const existing = callSnap.data();
      if (readState(existing) !== 'reserved') return;
      if (existing?.['usageUnknown'] === true) return;
      const totalUsd = readNumber(monthSnap.data(), 'totalUsd');
      const reservedUsd = readNumber(existing, 'reservedUsd');
      const nextReserved = Math.max(0, input.costUsd);
      tx.set(callPath, {
        ...existing,
        reservedUsd: nextReserved,
        costUsd: nextReserved,
        costSource: input.costSource,
        ...(input.hfCostUsd !== undefined ? { hfCostUsd: input.hfCostUsd } : {}),
        ...(input.callCosts !== undefined ? { callCosts: input.callCosts } : {}),
        ts: input.updatedAt,
      });
      tx.set(monthPath, {
        totalUsd: totalUsd - reservedUsd + nextReserved,
        updatedAt: input.updatedAt,
      });
    });
  }

  async settle(input: {
    month: string;
    callId: string;
    costUsd: number;
    updatedAt: string;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    /** Cost reported by the HF router, when present. */
    hfCostUsd?: number;
    /** Where `costUsd` came from: the router bill or the price table. */
    costSource: CostSource;
  }): Promise<SettledCall> {
    return this.db.transaction(async (tx): Promise<SettledCall> => {
      const monthPath = spendMonthPath(input.month);
      const callPath = spendCallPath(input.month, input.callId);
      const monthSnap = await tx.get(monthPath);
      const callSnap = await tx.get(callPath);
      const totalUsd = readNumber(monthSnap.data(), 'totalUsd');
      const existing = callSnap.data();
      if (readState(existing) === 'settled') {
        return { totalUsd, duplicate: true, costUsd: readNumber(existing, 'costUsd') };
      }
      const reservedUsd = readNumber(existing, 'reservedUsd');
      const nextTotal = totalUsd - reservedUsd + input.costUsd;
      const prior: Record<string, unknown> = { ...(existing ?? {}) };
      delete prior['usageUnknown'];
      delete prior['usageUnknownReason'];
      const cacheHitRate =
        input.inputTokens === 0 ? 0 : input.cachedInputTokens / input.inputTokens;
      tx.set(callPath, {
        ...prior,
        state: 'settled',
        costUsd: input.costUsd,
        costSource: input.costSource,
        ...(input.hfCostUsd !== undefined ? { hfCostUsd: input.hfCostUsd } : {}),
        reservedUsd,
        inputTokens: input.inputTokens,
        outputTokens: input.outputTokens,
        cachedInputTokens: input.cachedInputTokens,
        cacheHitRate,
        ts: input.updatedAt,
      });
      tx.set(monthPath, {
        totalUsd: nextTotal,
        updatedAt: input.updatedAt,
      });
      return { totalUsd: nextTotal, duplicate: false, costUsd: input.costUsd };
    });
  }

  /**
   * Keep a reservation counted against the monthly cap when a call may have
   * run but its actual token usage could not be determined.
   */
  async markUsageUnknown(
    month: string,
    callId: string,
    updatedAt: string,
    reason?: string,
  ): Promise<void> {
    await this.db.transaction(async (tx): Promise<void> => {
      const callPath = spendCallPath(month, callId);
      const callSnap = await tx.get(callPath);
      const existing = callSnap.data();
      if (readState(existing) !== 'reserved') return;
      tx.set(callPath, {
        ...existing,
        state: 'reserved',
        usageUnknown: true,
        ...(reason !== undefined ? { usageUnknownReason: reason } : {}),
        ts: updatedAt,
      });
    });
  }

  async release(month: string, callId: string, updatedAt: string): Promise<void> {
    await this.db.transaction(async (tx): Promise<void> => {
      const monthPath = spendMonthPath(month);
      const callPath = spendCallPath(month, callId);
      const monthSnap = await tx.get(monthPath);
      const callSnap = await tx.get(callPath);
      const existing = callSnap.data();
      if (readState(existing) !== 'reserved') return;
      if (existing?.['usageUnknown'] === true) return;
      const totalUsd = readNumber(monthSnap.data(), 'totalUsd');
      const reservedUsd = readNumber(existing, 'reservedUsd');
      tx.delete(callPath);
      tx.set(monthPath, {
        totalUsd: totalUsd - reservedUsd,
        updatedAt,
      });
    });
  }
}

/**
 * In-memory SpendDb. Writes commit only when the transaction callback returns.
 */
export class MemorySpendDb implements SpendDb {
  readonly docs = new Map<string, Record<string, unknown>>();
  private tail: Promise<void> = Promise.resolve();

  async transaction<T>(fn: (tx: SpendTransaction) => Promise<T>): Promise<T> {
    const run = this.tail.then((): Promise<T> => this.runTransaction(fn));
    this.tail = run.then((): void => undefined, (): void => undefined);
    return run;
  }

  private async runTransaction<T>(fn: (tx: SpendTransaction) => Promise<T>): Promise<T> {
    const staged = new Map<string, Record<string, unknown>>();
    for (const [path, data] of this.docs) {
      staged.set(path, { ...data });
    }
    const deleted = new Set<string>();
    const tx: SpendTransaction = {
      get: (path: string): Promise<SpendDoc> => {
        const data = deleted.has(path) ? undefined : staged.get(path);
        const snap: SpendDoc = {
          exists: data !== undefined,
          data: () => (data === undefined ? undefined : { ...data }),
        };
        return Promise.resolve(snap);
      },
      set: (path: string, data: Record<string, unknown>): void => {
        deleted.delete(path);
        staged.set(path, { ...data });
      },
      delete: (path: string): void => {
        deleted.add(path);
        staged.delete(path);
      },
    };
    const result = await fn(tx);
    this.docs.clear();
    for (const [path, data] of staged) {
      this.docs.set(path, data);
    }
    return result;
  }
}
