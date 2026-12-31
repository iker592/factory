import { describe, expect, it } from 'vitest';
import { promises as fs } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomBytes } from 'crypto';
import { DagExecutor } from '../packages/sdk/src/dag-executor.js';
import type { DagSpec } from '../packages/sdk/src/dag-types.js';
import { HF_PRICES } from '../packages/sdk/src/hf-prices.js';
import {
  HfSpendGuard,
  readHfMonthlyCapUsd,
  utcMonthId,
  wouldPassCap,
} from '../packages/sdk/src/hf-spend.js';
import {
  DocumentSpendLedger,
  MIN_RECONCILE_AGE_MS,
  MemorySpendDb,
  spendCallPath,
  spendMonthPath,
  type SpendDb,
} from '../packages/sdk/src/spend-ledger.js';
import { createFirestoreSpendLedgerFromClient } from '../packages/sdk/src/spend-firestore.js';
import { runGuardedTicket } from '../packages/sdk/src/ticket-runner.js';
import type { BoardEvent, EventSink } from '../packages/sdk/src/storage.js';
import type { CompletionRequest, CompletionResponse, Runtime, StreamEvent } from '../packages/sdk/src/runtime.js';

const QWEN = 'Qwen/Qwen4-35B-A3B';
const MILLION_IN = { inputTokens: 1_000_000, outputTokens: 0, cachedInputTokens: 0 };
const DECEMBER = new Date('2026-12-10T12:00:00.000Z');

class MemoryEvents implements EventSink {
  readonly events: BoardEvent[] = [];

  append(event: BoardEvent): Promise<void> {
    const index = this.events.findIndex(existing => existing.runId === event.runId && existing.seq === event.seq);
    if (index >= 0) this.events[index] = event;
    else this.events.push(event);
    return Promise.resolve();
  }

  read(runId: string, fromSeq = 0): Promise<BoardEvent[]> {
    return Promise.resolve(
      this.events.filter(event => event.runId === runId && event.seq >= fromSeq),
    );
  }
}

class RecordingRuntime implements Runtime {
  readonly calls: string[] = [];

  constructor(private readonly model: string) {}

  getName(): string {
    return 'fake';
  }

  getModel(): string {
    return this.model;
  }

  complete(_request: CompletionRequest): Promise<CompletionResponse> {
    this.calls.push(this.model);
    return Promise.resolve({
      content: 'success',
      usage: {
        promptTokens: MILLION_IN.inputTokens,
        completionTokens: MILLION_IN.outputTokens,
        cachedTokens: MILLION_IN.cachedInputTokens,
        totalTokens: MILLION_IN.inputTokens,
      },
    });
  }

  streamComplete(request: CompletionRequest, _onEvent: (event: StreamEvent) => void): Promise<CompletionResponse> {
    return this.complete(request);
  }
}

function guardFor(db: MemorySpendDb, capUsd: number, events?: EventSink): HfSpendGuard {
  return new HfSpendGuard(new DocumentSpendLedger(db), {
    capUsd,
    now: (): Date => DECEMBER,
    ...(events ? { events } : {}),
  });
}

describe('HF monthly spend guard', () => {
  it('uses a $50 cap unless one is configured', () => {
    expect(HF_PRICES.defaultCapUsd).toBe(50);
    expect(readHfMonthlyCapUsd({})).toBe(50);
    expect(readHfMonthlyCapUsd({ HF_MONTHLY_CAP_USD: '12.5' })).toBe(12.5);
    expect(() => readHfMonthlyCapUsd({ HF_MONTHLY_CAP_USD: '0' })).toThrow(/greater than 0/);
    const ledger = new DocumentSpendLedger(new MemorySpendDb());
    expect(new HfSpendGuard(ledger, { capUsd: readHfMonthlyCapUsd({}), now: (): Date => DECEMBER }).capUsd).toBe(50);
  });

  it('allows a call that lands on the cap and refuses one that would pass it', async () => {
    const db = new MemorySpendDb();
    const onCap = guardFor(db, 0.06);
    const atCap = await onCap.decide({ model: QWEN, ...MILLION_IN });
    expect(atCap.allowed).toBe(true);
    expect(wouldPassCap(0.06, 0, 0.06)).toBe(false);
    expect(wouldPassCap(0.06, 0.06, 0.06)).toBe(true);

    const begun = await onCap.beginCall({ callId: 'seed', runId: 'run-seed', model: QWEN, ...MILLION_IN });
    expect(begun.allowed).toBe(true);
    await onCap.finishCall({ callId: 'seed', runId: 'run-seed', seq: 1, model: QWEN, ...MILLION_IN });

    const tight = guardFor(db, 0.06);
    const over = await tight.decide({ model: QWEN, ...MILLION_IN });
    expect(over.allowed).toBe(false);
    if (!over.allowed) expect(over.reason).toBe('budget_exceeded');
  });

  it('records each model_call once in the month document', async () => {
    const db = new MemorySpendDb();
    const events = new MemoryEvents();
    const guard = guardFor(db, 50, events);
    await guard.beginCall({ callId: 'call-1', runId: 'run-1', model: QWEN, ...MILLION_IN });
    const first = await guard.finishCall({
      callId: 'call-1',
      runId: 'run-1',
      seq: 1,
      model: QWEN,
      ...MILLION_IN,
    });
    const second = await guard.finishCall({
      callId: 'call-1',
      runId: 'run-1',
      seq: 1,
      model: QWEN,
      ...MILLION_IN,
    });

    expect(first.duplicate).toBe(false);
    expect(first.costUsd).toBe(0.06);
    expect(second.duplicate).toBe(true);
    expect(second.monthToDateUsd).toBeCloseTo(0.06, 8);
    expect(events.events.filter(event => event.kind === 'model_call')).toHaveLength(1);
    expect(events.events[0]).toMatchObject({
      kind: 'model_call',
      runId: 'run-1',
      seq: 1,
      data: {
        model: QWEN,
        callId: 'call-1',
        inputTokens: 1_000_000,
        outputTokens: 0,
        cachedInputTokens: 0,
        usd: 0.06,
      },
    });

    const month = db.docs.get(spendMonthPath('2026-12'));
    const call = db.docs.get(spendCallPath('2026-12', 'call-1'));
    expect(month?.['totalUsd']).toBeCloseTo(0.06, 8);
    expect(call).toMatchObject({
      state: 'settled',
      model: QWEN,
      runId: 'run-1',
      costUsd: 0.06,
      inputTokens: 1_000_000,
    });
    expect(utcMonthId(DECEMBER)).toBe('2026-12');
    expect(utcMonthId(new Date('2026-12-31T23:30:00.000Z'))).toBe('2026-12');
    expect(utcMonthId(new Date('2027-01-01T00:30:00.000Z'))).toBe('2027-01');
  });

  it('keeps January spend off the December total', async () => {
    const db = new MemorySpendDb();
    const december = new HfSpendGuard(new DocumentSpendLedger(db), {
      capUsd: 50,
      now: (): Date => new Date('2026-12-15T00:00:00.000Z'),
    });
    await december.beginCall({ callId: 'dec', runId: 'run-d', model: QWEN, ...MILLION_IN });
    await december.finishCall({ callId: 'dec', runId: 'run-d', seq: 1, model: QWEN, ...MILLION_IN });

    const january = new HfSpendGuard(new DocumentSpendLedger(db), {
      capUsd: 50,
      now: (): Date => new Date('2027-01-02T00:00:00.000Z'),
    });
    const decision = await january.decide({ model: QWEN, ...MILLION_IN });
    expect(decision.allowed).toBe(true);
    expect(decision.month).toBe('2027-01');
    expect(decision.monthToDateUsd).toBe(0);
  });

  it('refuses to start a ticket once the next call would pass the cap', async () => {
    const db = new MemorySpendDb();
    const seeding = guardFor(db, 1);
    await seeding.beginCall({ callId: 'already', runId: 'earlier', model: QWEN, ...MILLION_IN });
    await seeding.finishCall({ callId: 'already', runId: 'earlier', seq: 1, model: QWEN, ...MILLION_IN });

    let started = false;
    const result = await runGuardedTicket('ticket-9', {
      guard: guardFor(db, 0.06),
      nextCall: { model: QWEN, ...MILLION_IN },
      start: () => {
        started = true;
        return Promise.resolve();
      },
    });

    expect(started).toBe(false);
    expect(result).toEqual({
      started: false,
      ticketId: 'ticket-9',
      reason: 'budget_exceeded',
      monthToDateUsd: 0.06,
      estimateUsd: 0.06,
      capUsd: 0.06,
    });
  });

  it('lets exactly one of two concurrent admissions through at the cap', async () => {
    const db = new MemorySpendDb();
    const guard = guardFor(db, 0.06);
    const call = { model: QWEN, ...MILLION_IN };
    const [first, second] = await Promise.all([
      guard.admit('ticket-a', call),
      guard.admit('ticket-b', call),
    ]);
    const decisions = [first, second];
    const allowed = decisions.filter(decision => decision.allowed);
    const denied = decisions.filter((decision): decision is Extract<typeof decision, { allowed: false }> => !decision.allowed);
    expect(allowed).toHaveLength(1);
    expect(denied.map(decision => decision.reason)).toEqual(['budget_exceeded']);
    expect(db.docs.get(spendMonthPath('2026-12'))?.['totalUsd']).toBe(0.06);
    const callIds = [...db.docs.keys()]
      .filter(path => path.includes('/calls/'))
      .map(path => path.slice(path.lastIndexOf('/') + 1));
    expect(callIds).toHaveLength(1);
    expect(['admit:ticket-a', 'admit:ticket-b']).toContain(callIds[0]);
  });

  it('starts a ticket when the next call fits', async () => {
    let started = false;
    const result = await runGuardedTicket('ticket-ok', {
      guard: guardFor(new MemorySpendDb(), 50),
      nextCall: { model: QWEN, ...HF_PRICES.defaultNextCall },
      start: () => {
        started = true;
        return Promise.resolve();
      },
    });
    expect(result.started).toBe(true);
    expect(started).toBe(true);
  });

  it('stops a running DAG with run_done reason budget_exceeded', async () => {
    const db = new MemorySpendDb();
    const events = new MemoryEvents();
    const guard = guardFor(db, 0.1, events);
    const runtime = new RecordingRuntime(QWEN);
    const testDir = join(tmpdir(), `hf-dag-${randomBytes(4).toString('hex')}`);
    await fs.mkdir(testDir, { recursive: true });
    const dag: DagSpec = {
      nodes: [
        {
          id: 'b1',
          role: 'builder',
          task: 'Build',
          fileScope: ['a.ts'],
          inputs: [],
          budget: { maxAttempts: 1, timeoutMs: 5000 },
        },
        {
          id: 'r1',
          role: 'reviewer',
          task: 'Review',
          fileScope: ['a.ts'],
          inputs: [],
          budget: { maxAttempts: 1, timeoutMs: 5000 },
        },
      ],
      edges: [{ from: 'b1', to: 'r1' }],
      maxParallelism: 1,
      totalBudgetCap: 4,
    };

    try {
      const result = await new DagExecutor({
        repoPath: testDir,
        boardPath: join(testDir, 'board.jsonl'),
        roleRuntimes: new Map([
          ['builder', runtime],
          ['reviewer', runtime],
        ]),
        hfSpend: { guard, runId: 'run-dag', nextCall: MILLION_IN },
      }).execute(dag);

      expect(runtime.calls).toEqual([QWEN]);
      expect(result.stoppedReason).toBe('budget_exceeded');
      expect(result.success).toBe(false);
      expect(result.nodeExecutions.get('b1')?.status).toBe('success');
      expect(result.nodeExecutions.get('r1')?.status).toBe('skipped');
      expect(result.events.some(event => event.type === 'model_call')).toBe(true);
      expect(result.events.some(event => event.type === 'dag_failed')).toBe(false);
      const done = result.events.find(event => event.type === 'run_done');
      expect(done?.data?.['reason']).toBe('budget_exceeded');

      const board = events.events;
      expect(board.map(event => event.kind)).toEqual(['model_call', 'run_done']);
      expect(board[1]).toMatchObject({
        kind: 'run_done',
        reason: 'budget_exceeded',
        runId: 'run-dag',
        capUsd: 0.1,
      });
      expect(db.docs.get(spendMonthPath('2026-12'))?.['totalUsd']).toBeCloseTo(0.06, 8);
    } finally {
      await fs.rm(testDir, { recursive: true, force: true });
    }
  });

  it('reserves the estimate so two ready nodes cannot both pass the cap', async () => {
    const events = new MemoryEvents();
    const guard = guardFor(new MemorySpendDb(), 0.06, events);
    const runtime = new RecordingRuntime(QWEN);
    const testDir = join(tmpdir(), `hf-dag-${randomBytes(4).toString('hex')}`);
    await fs.mkdir(testDir, { recursive: true });
    const node = (id: string): DagSpec['nodes'][number] => ({
      id,
      role: 'builder',
      task: id,
      fileScope: [`${id}.ts`],
      inputs: [],
      budget: { maxAttempts: 1, timeoutMs: 5000 },
    });
    const dag: DagSpec = {
      nodes: [node('b1'), node('b2')],
      edges: [],
      maxParallelism: 2,
      totalBudgetCap: 4,
    };

    try {
      const result = await new DagExecutor({
        repoPath: testDir,
        boardPath: join(testDir, 'board.jsonl'),
        roleRuntimes: new Map([['builder', runtime]]),
        hfSpend: { guard, runId: 'run-parallel', nextCall: MILLION_IN },
      }).execute(dag);

      expect(runtime.calls).toHaveLength(1);
      expect(result.stoppedReason).toBe('budget_exceeded');
      const statuses = [result.nodeExecutions.get('b1')?.status, result.nodeExecutions.get('b2')?.status];
      expect(statuses.filter(status => status === 'success')).toHaveLength(1);
      expect(statuses.filter(status => status === 'skipped')).toHaveLength(1);
      expect(events.events.map(event => event.kind)).toEqual(['model_call', 'run_done']);
    } finally {
      await fs.rm(testDir, { recursive: true, force: true });
    }
  });

  it('does not start a DAG node when the ledger is already at the cap', async () => {
    const db = new MemorySpendDb();
    const seeding = guardFor(db, 1);
    await seeding.beginCall({ callId: 'spent', runId: 'old', model: QWEN, ...MILLION_IN });
    await seeding.finishCall({ callId: 'spent', runId: 'old', seq: 1, model: QWEN, ...MILLION_IN });

    const events = new MemoryEvents();
    const runtime = new RecordingRuntime(QWEN);
    const testDir = join(tmpdir(), `hf-dag-${randomBytes(4).toString('hex')}`);
    await fs.mkdir(testDir, { recursive: true });
    const dag: DagSpec = {
      nodes: [
        {
          id: 'b1',
          role: 'builder',
          task: 'Build',
          fileScope: ['a.ts'],
          inputs: [],
          budget: { maxAttempts: 1, timeoutMs: 5000 },
        },
      ],
      edges: [],
      maxParallelism: 1,
      totalBudgetCap: 2,
    };

    try {
      const result = await new DagExecutor({
        repoPath: testDir,
        boardPath: join(testDir, 'board.jsonl'),
        roleRuntimes: new Map([['builder', runtime]]),
        hfSpend: { guard: guardFor(db, 0.06, events), runId: 'run-full', nextCall: MILLION_IN },
      }).execute(dag);

      expect(runtime.calls).toEqual([]);
      expect(result.stoppedReason).toBe('budget_exceeded');
      expect(result.nodeExecutions.get('b1')?.status).toBe('skipped');
      expect(events.events.map(event => event.kind)).toEqual(['run_done']);
      expect(events.events[0]).toMatchObject({ reason: 'budget_exceeded' });
    } finally {
      await fs.rm(testDir, { recursive: true, force: true });
    }
  });

  describe('FirestoreSpendDb.listCallIds', () => {
    it('lists call ids from the spend/{month}/calls collection', async () => {
      const listed: string[] = [];
      const client = {
        doc: (path: string): { path: string } => ({ path }),
        runTransaction: async <T,>(fn: (tx: unknown) => Promise<T>): Promise<T> =>
          fn({
            get: (): Promise<{ exists: boolean; data: () => undefined }> =>
              Promise.resolve({ exists: false, data: (): undefined => undefined }),
            set: (): undefined => undefined,
            delete: (): undefined => undefined,
          }),
        collection: (path: string): {
          listDocuments: () => Promise<Array<{ path: string; id?: string }>>;
        } => {
          listed.push(path);
          return {
            listDocuments: (): Promise<Array<{ path: string; id?: string }>> =>
              Promise.resolve([
                { path: `spend/2026-12/calls/call-b`, id: 'call-b' },
                { path: `spend/2026-12/calls/call-a` },
              ]),
          };
        },
      };
      const ledger = createFirestoreSpendLedgerFromClient(client);
      expect(await ledger.listCallIds('2026-12')).toEqual(['call-a', 'call-b']);
      expect(listed).toEqual(['spend/2026-12/calls']);
    });

    it('falls back to collection().get() when listDocuments is unavailable', async () => {
      const client = {
        doc: (path: string): { path: string } => ({ path }),
        runTransaction: async <T,>(fn: (tx: unknown) => Promise<T>): Promise<T> =>
          fn({
            get: (): Promise<{ exists: boolean; data: () => undefined }> =>
              Promise.resolve({ exists: false, data: (): undefined => undefined }),
            set: (): undefined => undefined,
            delete: (): undefined => undefined,
          }),
        collection: (): {
          get: () => Promise<{
            docs: Array<{ id?: string; ref?: { path: string } }>;
          }>;
        } => ({
          get: (): Promise<{ docs: Array<{ id?: string; ref?: { path: string } }> }> =>
            Promise.resolve({
              docs: [
                { id: 'call-z', ref: { path: 'spend/2026-12/calls/call-z' } },
                { ref: { path: 'spend/2026-12/calls/call-y' } },
              ],
            }),
        }),
      };
      const ledger = createFirestoreSpendLedgerFromClient(client);
      expect(await ledger.listCallIds('2026-12')).toEqual(['call-y', 'call-z']);
    });
  });

  describe('reconcileUnknownReservations', () => {
    const jobGone = (): boolean => true;
    const jobAlive = (): boolean => false;

    it('settles a timed-out usageUnknown reservation when usage is provided and the Job is gone', async () => {
      const db = new MemorySpendDb();
      const guard = guardFor(db, 50);
      await guard.reservePodCap({ callId: 'timed-out', runId: 'run-1', model: QWEN, podCapUsd: 0.25 });
      await guard.markCallUsageUnknown('timed-out', 'node_timeout');
      expect(db.docs.get(spendMonthPath('2026-12'))?.['totalUsd']).toBeCloseTo(0.25, 8);

      const result = await guard.reconcileUnknownReservations({
        resolveCostUsd: (call) => (call.callId === 'timed-out' ? 0.04 : undefined),
        isJobGone: jobGone,
      });

      expect(result.settled).toEqual([{ callId: 'timed-out', costUsd: 0.04, reservedUsd: 0.25 }]);
      expect(result.released).toEqual([]);
      const call = db.docs.get(spendCallPath('2026-12', 'timed-out'));
      expect(call?.['state']).toBe('settled');
      expect(call?.['costUsd']).toBeCloseTo(0.04, 8);
      expect(call?.['reconciled']).toBe(true);
      expect(call?.['usageUnknown']).toBeUndefined();
      // The month total moves by costUsd - reservedUsd, not by the full hold.
      expect(db.docs.get(spendMonthPath('2026-12'))?.['totalUsd']).toBeCloseTo(0.04, 8);
    });

    it('does NOT settle while the Job is still alive, and DOES settle once it is gone', async () => {
      const db = new MemorySpendDb();
      const guard = guardFor(db, 50);
      await guard.reservePodCap({ callId: 'alive', runId: 'run-1', model: QWEN, podCapUsd: 0.25 });
      await guard.markCallUsageUnknown('alive', 'node_timeout');

      const whileAlive = await guard.reconcileUnknownReservations({
        resolveCostUsd: () => 0.04,
        isJobGone: jobAlive,
      });
      expect(whileAlive.settled).toEqual([]);
      expect(whileAlive.released).toEqual([]);
      expect(whileAlive.skipped).toEqual(['alive']);
      // The full $0.25 reservation is untouched while the pod may still spend.
      expect(db.docs.get(spendMonthPath('2026-12'))?.['totalUsd']).toBeCloseTo(0.25, 8);
      expect(db.docs.get(spendCallPath('2026-12', 'alive'))?.['state']).toBe('reserved');

      const onceGone = await guard.reconcileUnknownReservations({
        resolveCostUsd: () => 0.04,
        isJobGone: jobGone,
      });
      expect(onceGone.settled).toEqual([{ callId: 'alive', costUsd: 0.04, reservedUsd: 0.25 }]);
      expect(db.docs.get(spendMonthPath('2026-12'))?.['totalUsd']).toBeCloseTo(0.04, 8);
    });

    it('rejects any maxAgeMs below the 20 minute minimum (including -1, 0 and 19 min)', async () => {
      const db = new MemorySpendDb();
      const guard = guardFor(db, 50);
      await guard.reservePodCap({ callId: 'x', runId: 'run-1', model: QWEN, podCapUsd: 0.25 });
      await guard.markCallUsageUnknown('x', 'node_timeout');

      for (const bad of [-1, 0, 19 * 60 * 1000, Number.NaN, Number.POSITIVE_INFINITY]) {
        await expect(
          guard.reconcileUnknownReservations({ maxAgeMs: bad, isJobGone: jobGone }),
        ).rejects.toThrow(/MIN_RECONCILE_AGE_MS|maxAgeMs/);
      }
      // Nothing was released by the rejected calls.
      expect(db.docs.get(spendMonthPath('2026-12'))?.['totalUsd']).toBeCloseTo(0.25, 8);
      expect(MIN_RECONCILE_AGE_MS).toBe(20 * 60 * 1000);
    });

    it('does NOT release a fresh reservation at month close (month close alone is not a reason)', async () => {
      const db = new MemorySpendDb();
      // Reserved 10 minutes before the month rolls over.
      const lateDecember = new HfSpendGuard(new DocumentSpendLedger(db), {
        capUsd: 50,
        now: (): Date => new Date('2026-12-31T23:50:00.000Z'),
      });
      await lateDecember.reservePodCap({ callId: 'fresh', runId: 'run-1', model: QWEN, podCapUsd: 0.25 });
      await lateDecember.markCallUsageUnknown('fresh', 'node_timeout');

      // January: 2026-12 is closed, but the reservation is only 15 minutes old.
      const january = new HfSpendGuard(new DocumentSpendLedger(db), {
        capUsd: 50,
        now: (): Date => new Date('2027-01-01T00:05:00.000Z'),
      });
      const result = await january.reconcileUnknownReservations({ month: '2026-12', isJobGone: jobGone });

      expect(result.released).toEqual([]);
      expect(result.settled).toEqual([]);
      expect(result.skipped).toEqual(['fresh']);
      expect(db.docs.get(spendMonthPath('2026-12'))?.['totalUsd']).toBeCloseTo(0.25, 8);
    });

    it('does NOT release an old reservation at month close while its Job is still alive', async () => {
      const db = new MemorySpendDb();
      const guard = guardFor(db, 50);
      await guard.reservePodCap({ callId: 'alive', runId: 'run-1', model: QWEN, podCapUsd: 0.25 });
      await guard.markCallUsageUnknown('alive', 'node_timeout');

      const january = new HfSpendGuard(new DocumentSpendLedger(db), {
        capUsd: 50,
        now: (): Date => new Date('2027-01-02T00:00:00.000Z'),
      });
      const result = await january.reconcileUnknownReservations({ month: '2026-12', isJobGone: jobAlive });

      expect(result.released).toEqual([]);
      expect(result.skipped).toEqual(['alive']);
      expect(db.docs.get(spendCallPath('2026-12', 'alive'))?.['state']).toBe('reserved');
      expect(db.docs.get(spendMonthPath('2026-12'))?.['totalUsd']).toBeCloseTo(0.25, 8);
    });

    it('releases an old usageUnknown reservation once its Job is confirmed gone', async () => {
      const db = new MemorySpendDb();
      const guard = guardFor(db, 50);
      await guard.reservePodCap({ callId: 'stale', runId: 'run-1', model: QWEN, podCapUsd: 0.25 });
      await guard.markCallUsageUnknown('stale', 'node_timeout');

      // Same month, but the reservation is 2 hours old and maxAgeMs is 1 hour.
      const later = new HfSpendGuard(new DocumentSpendLedger(db), {
        capUsd: 50,
        now: (): Date => new Date('2026-12-10T14:00:00.000Z'),
      });
      const result = await later.reconcileUnknownReservations({
        maxAgeMs: 60 * 60 * 1000,
        isJobGone: jobGone,
      });

      expect(result.released).toEqual([{ callId: 'stale', reservedUsd: 0.25 }]);
      expect(db.docs.get(spendMonthPath('2026-12'))?.['totalUsd']).toBeCloseTo(0, 8);
    });

    it('keeps a fresh usageUnknown reservation even when its Job is gone', async () => {
      const db = new MemorySpendDb();
      const guard = guardFor(db, 50);
      await guard.reservePodCap({ callId: 'fresh', runId: 'run-1', model: QWEN, podCapUsd: 0.25 });
      await guard.markCallUsageUnknown('fresh', 'node_timeout');

      const result = await guard.reconcileUnknownReservations({
        maxAgeMs: 60 * 60 * 1000,
        isJobGone: jobGone,
      });

      expect(result.released).toEqual([]);
      expect(result.settled).toEqual([]);
      expect(result.skipped).toEqual(['fresh']);
      expect(db.docs.get(spendMonthPath('2026-12'))?.['totalUsd']).toBeCloseTo(0.25, 8);
    });

    it('clamps the month total at zero when releasing an over-held reservation', async () => {
      const db = new MemorySpendDb();
      const guard = guardFor(db, 50);
      await guard.reservePodCap({ callId: 'held', runId: 'run-1', model: QWEN, podCapUsd: 0.25 });
      await guard.markCallUsageUnknown('held', 'node_timeout');
      // Simulate a month total that is already below the reservation.
      db.docs.set(spendMonthPath('2026-12'), { totalUsd: 0.1, updatedAt: '2026-12-10T12:00:00.000Z' });

      const january = new HfSpendGuard(new DocumentSpendLedger(db), {
        capUsd: 50,
        now: (): Date => new Date('2027-01-02T00:00:00.000Z'),
      });
      await january.reconcileUnknownReservations({ month: '2026-12', isJobGone: jobGone });

      expect(db.docs.get(spendMonthPath('2026-12'))?.['totalUsd']).toBe(0);
    });

    it('throws instead of returning [] when the SpendDb cannot list call ids', async () => {
      const db = new MemorySpendDb();
      const guard = guardFor(db, 50);
      await guard.reservePodCap({ callId: 'hidden', runId: 'run-1', model: QWEN, podCapUsd: 0.25 });
      await guard.markCallUsageUnknown('hidden', 'node_timeout');

      // A SpendDb without listCallIds must NOT silently look like "no calls".
      const noListDb: SpendDb = {
        transaction: (fn) => db.transaction(fn),
      };
      const ledger = new DocumentSpendLedger(noListDb);
      await expect(ledger.listCallIds('2026-12')).rejects.toThrow(/listCallIds/);
      await expect(
        ledger.reconcileUnknownReservations({
          month: '2026-12',
          currentMonth: '2026-12',
          now: DECEMBER,
          isJobGone: jobGone,
          updatedAt: DECEMBER.toISOString(),
        }),
      ).rejects.toThrow(/listCallIds/);
    });
  });
});
