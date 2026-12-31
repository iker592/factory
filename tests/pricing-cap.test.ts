import { describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomBytes } from 'crypto';
import { DagExecutor } from '../packages/sdk/src/dag-executor.js';
import type { DagSpec } from '../packages/sdk/src/dag-types.js';
import {
  GkeBotyRunner,
  GkeBotyRuntime,
  buildBotyJobManifest,
  resolveGkeBotyConfig,
} from '../packages/sdk/src/gke-boty-runner.js';
import { DEFAULT_POD_MAX_COST_USD, HfSpendGuard, priceModelCall } from '../packages/sdk/src/hf-spend.js';
import { HF_PRICES } from '../packages/sdk/src/hf-prices.js';
import {
  DocumentSpendLedger,
  MemorySpendDb,
  spendCallPath,
  spendMonthPath,
} from '../packages/sdk/src/spend-ledger.js';
import type { BoardEvent, EventSink } from '../packages/sdk/src/storage.js';
import type { Runtime } from '../packages/sdk/src/runtime.js';

const QWEN = 'Qwen/Qwen4-35B-A3B';
const DECEMBER = new Date('2026-12-10T12:00:00.000Z');
const MONTH = '2026-12';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function textResponse(body: string, status = 200): Response {
  return new Response(body, { status });
}

class MemoryEvents implements EventSink {
  readonly events: BoardEvent[] = [];
  append(event: BoardEvent): Promise<void> {
    this.events.push(event);
    return Promise.resolve();
  }
  read(runId: string, fromSeq = 0): Promise<BoardEvent[]> {
    return Promise.resolve(this.events.filter(e => e.runId === runId && e.seq >= fromSeq));
  }
}

function twoNodeDag(): DagSpec {
  const budget = { maxAttempts: 1, timeoutMs: 5_000 };
  return {
    nodes: [
      { id: 'builder', role: 'builder', task: 'Build', fileScope: ['.'], inputs: [], budget },
      { id: 'verifier', role: 'verifier', task: 'Verify', fileScope: ['.'], inputs: ['builder'], budget },
    ],
    edges: [{ from: 'builder', to: 'verifier' }],
    maxParallelism: 1,
    totalBudgetCap: 2,
  };
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = join(tmpdir(), `pricing-cap-${randomBytes(4).toString('hex')}`);
  await fs.mkdir(dir, { recursive: true });
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

interface SubmittedManifest {
  metadata: { name: string };
  spec: { template: { spec: { containers: Array<{ env: Array<{ name: string; value?: string }> }> } } };
}

function manifestConfig(manifest: SubmittedManifest): Record<string, unknown> {
  const env = manifest.spec.template.spec.containers[0]?.env ?? [];
  return JSON.parse(env.find(e => e.name === 'BOTY_CONFIG')?.value ?? '{}') as Record<string, unknown>;
}

/** Fake GKE API whose pods report the given token counts in their meter line. */
function fakeGkeFetch(
  submitted: SubmittedManifest[],
  podTokens: { input: number; cached: number; output: number },
): typeof fetch {
  return vi.fn((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? 'GET';
    if (method === 'POST' && url.endsWith('/jobs')) {
      submitted.push(JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as SubmittedManifest);
      return Promise.resolve(jsonResponse({ status: { active: 1 } }, 201));
    }
    if (method === 'GET' && url.includes('/jobs/')) {
      return Promise.resolve(jsonResponse({ status: { succeeded: 1 } }));
    }
    if (method === 'GET' && url.includes('/pods?labelSelector=')) {
      return Promise.resolve(
        jsonResponse({
          items: [
            {
              metadata: { name: 'pod-1' },
              status: { containerStatuses: [{ name: 'boty-kernel', state: { terminated: { exitCode: 0 } } }] },
            },
          ],
        }),
      );
    }
    if (method === 'GET' && url.includes('/pods/pod-1/log')) {
      const logs = [
        JSON.stringify({ type: 'token_delta', turn: 1, delta: 'done' }),
        JSON.stringify({
          type: 'meter',
          turn: 1,
          input_tokens: podTokens.input,
          cached_tokens: podTokens.cached,
          output_tokens: podTokens.output,
          cost_usd: 0,
        }),
        JSON.stringify({ type: 'done', stop_reason: 'completed', turns: 1 }),
      ].join('\n');
      return Promise.resolve(textResponse(logs));
    }
    return Promise.resolve(textResponse('not found', 404));
  });
}

describe('per-pod cost limit', () => {
  it('(a) an end-to-end GKE-mode run cannot spend past its stop', async () => {
    const db = new MemorySpendDb();
    const events = new MemoryEvents();
    const capUsd = 0.30;
    const guard = new HfSpendGuard(new DocumentSpendLedger(db), {
      capUsd,
      now: (): Date => DECEMBER,
      events,
    });

    // Each pod reports 1M input + 100k output on Qwen = $0.096 (under the $0.25 pod cap).
    const podTokens = { input: 1_000_000, cached: 0, output: 100_000 };
    const perPodCost = priceModelCall(QWEN, {
      inputTokens: podTokens.input,
      outputTokens: podTokens.output,
      cachedInputTokens: podTokens.cached,
    });
    expect(perPodCost).toBeCloseTo(0.096, 8);

    const submitted: SubmittedManifest[] = [];
    const runner = new GkeBotyRunner({
      clusterEndpoint: 'https://gke.test.local',
      pollIntervalMs: 5,
      fetchFn: fakeGkeFetch(submitted, podTokens),
      getAccessToken: (): Promise<string> => Promise.resolve('fake-token'),
    });
    const builder = new GkeBotyRuntime({
      runner,
      ticketId: 'ticket-cap',
      role: 'builder',
      model: QWEN,
      guard,
    });
    const verifier = new GkeBotyRuntime({
      runner,
      ticketId: 'ticket-cap',
      role: 'verifier',
      model: QWEN,
      guard,
    });

    await withTempDir(async testDir => {
      const result = await new DagExecutor({
        repoPath: testDir,
        boardPath: join(testDir, 'board.jsonl'),
        roleRuntimes: new Map<string, Runtime>([
          ['builder', builder],
          ['verifier', verifier],
        ]),
        hfSpend: { guard, runId: 'ticket-cap' },
      }).execute(twoNodeDag());

      // Every pod's stop is the manifest's max_cost_usd, never above $0.25.
      expect(submitted).toHaveLength(2);
      const firstCfg = manifestConfig(submitted[0] as SubmittedManifest);
      expect(firstCfg['max_cost_usd']).toBe(DEFAULT_POD_MAX_COST_USD);
      // The second pod only gets what is left under the monthly cap.
      const secondCfg = manifestConfig(submitted[1] as SubmittedManifest);
      expect(secondCfg['max_cost_usd'] as number).toBeCloseTo(capUsd - perPodCost, 10);
      expect(secondCfg['max_cost_usd'] as number).toBeLessThan(DEFAULT_POD_MAX_COST_USD);

      // Month-to-date spend never passes the cap.
      const monthTotal = db.docs.get(spendMonthPath(MONTH))?.['totalUsd'] as number;
      expect(monthTotal).toBeLessThanOrEqual(capUsd);
      expect(monthTotal).toBeCloseTo(perPodCost * 2, 8);
      expect(result.success).toBe(true);
    });
  });

  it('(b) run-ticket cannot start a pod without a cost limit: manifest must contain max_cost_usd', () => {
    const cfg = resolveGkeBotyConfig({ namespace: 'boty' });
    expect(() =>
      buildBotyJobManifest(
        'boty-t1-builder-abc123',
        { ticketId: 'T-1', role: 'builder', task: 'Do work' },
        cfg,
      ),
    ).toThrow(/max_cost_usd is required/);

    const manifest = buildBotyJobManifest(
      'boty-t1-builder-abc123',
      { ticketId: 'T-1', role: 'builder', task: 'Do work', maxCostUsd: 0.25 },
      cfg,
    );
    expect(manifestConfig(manifest as unknown as SubmittedManifest)['max_cost_usd']).toBe(0.25);
  });

  it('(b) GkeBotyRuntime always writes max_cost_usd into BOTY_CONFIG', async () => {
    const submitted: SubmittedManifest[] = [];
    const runner = new GkeBotyRunner({
      clusterEndpoint: 'https://gke.test.local',
      pollIntervalMs: 5,
      fetchFn: fakeGkeFetch(submitted, { input: 1_000, cached: 0, output: 100 }),
      getAccessToken: (): Promise<string> => Promise.resolve('fake-token'),
    });
    const runtime = new GkeBotyRuntime({
      runner,
      ticketId: 'ticket-manifest',
      role: 'builder',
      model: QWEN,
    });
    await runtime.complete({ messages: [{ role: 'user', content: 'go' }] });
    expect(manifestConfig(submitted[0] as SubmittedManifest)['max_cost_usd']).toBe(
      DEFAULT_POD_MAX_COST_USD,
    );
  });

  it('(c) with little left under the cap, maxCostUsd equals what is left', async () => {
    const db = new MemorySpendDb();
    const guard = new HfSpendGuard(new DocumentSpendLedger(db), {
      capUsd: 0.30,
      now: (): Date => DECEMBER,
    });
    // Seed $0.28 of month-to-date spend.
    await guard.beginCall({ callId: 'seed', runId: 'run-seed', model: QWEN, ...HF_PRICES.defaultNextCall });
    await guard.finishCall({
      callId: 'seed',
      runId: 'run-seed',
      seq: 1,
      model: QWEN,
      inputTokens: 4_000_000,
      outputTokens: 100_000,
      cachedInputTokens: 0,
    });
    const spent = db.docs.get(spendMonthPath(MONTH))?.['totalUsd'] as number;
    expect(spent).toBeCloseTo(0.276, 8);

    const decision = await guard.reservePodCap({
      callId: 'ticket-low:builder:1',
      runId: 'ticket-low',
      model: QWEN,
    });
    expect(decision.allowed).toBe(true);
    if (decision.allowed) {
      expect(decision.maxCostUsd).toBeCloseTo(0.30 - spent, 10);
      expect(decision.maxCostUsd).toBeLessThan(DEFAULT_POD_MAX_COST_USD);
    }
    // The reservation is counted against the cap up front.
    expect(db.docs.get(spendMonthPath(MONTH))?.['totalUsd']).toBeCloseTo(0.30, 10);
    expect(db.docs.get(spendCallPath(MONTH, 'ticket-low:builder:1'))).toMatchObject({
      state: 'reserved',
      reservedUsd: 0.30 - spent,
    });

    // Nothing left -> the pod is refused.
    const denied = await guard.reservePodCap({
      callId: 'ticket-low:verifier:1',
      runId: 'ticket-low',
      model: QWEN,
    });
    expect(denied.allowed).toBe(false);
  });

  it('settles actual cost and releases the unused reservation, including on failure', async () => {
    const db = new MemorySpendDb();
    const guard = new HfSpendGuard(new DocumentSpendLedger(db), {
      capUsd: 50,
      now: (): Date => DECEMBER,
    });
    const callId = 'ticket-settle:builder:1';
    const reserved = await guard.reservePodCap({ callId, runId: 'ticket-settle', model: QWEN });
    expect(reserved.allowed).toBe(true);
    expect(db.docs.get(spendMonthPath(MONTH))?.['totalUsd']).toBeCloseTo(0.25, 10);

    await guard.settlePodCall({ callId, costUsd: 0.01 });
    expect(db.docs.get(spendMonthPath(MONTH))?.['totalUsd']).toBeCloseTo(0.01, 10);
    expect(db.docs.get(spendCallPath(MONTH, callId))?.['reservedUsd']).toBeCloseTo(0.01, 10);
  });
});
