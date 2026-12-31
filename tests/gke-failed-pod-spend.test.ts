import { describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomBytes } from 'crypto';
import { DagExecutor } from '../packages/sdk/src/dag-executor.js';
import type { DagSpec } from '../packages/sdk/src/dag-types.js';
import { GkeBotyRunner, GkeBotyRuntime } from '../packages/sdk/src/gke-boty-runner.js';
import { HfSpendGuard, priceModelCall } from '../packages/sdk/src/hf-spend.js';
import { HF_PRICES } from '../packages/sdk/src/hf-prices.js';
import {
  DocumentSpendLedger,
  MemorySpendDb,
  spendCallPath,
  spendMonthPath,
} from '../packages/sdk/src/spend-ledger.js';
import type { BoardEvent, EventSink } from '../packages/sdk/src/storage.js';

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

function singleBuilderDag(timeoutMs = 5_000): DagSpec {
  return {
    nodes: [
      {
        id: 'builder',
        role: 'builder',
        task: 'Implement change',
        fileScope: ['src/a.ts'],
        inputs: [],
        budget: { maxAttempts: 1, timeoutMs },
      },
    ],
    edges: [],
    maxParallelism: 1,
    totalBudgetCap: 5,
  };
}

class MemoryEvents implements EventSink {
  readonly events: BoardEvent[] = [];

  append(event: BoardEvent): Promise<void> {
    this.events.push(event);
    return Promise.resolve();
  }

  read(runId: string, fromSeq = 0): Promise<BoardEvent[]> {
    return Promise.resolve(
      this.events.filter(event => event.runId === runId && event.seq >= fromSeq),
    );
  }
}


/** Call ids are keyed by a unique attempt id, so look the call doc up by prefix. */
function findCallDoc(
  db: MemorySpendDb,
  prefix: string,
): { path: string; doc: Record<string, unknown> } | undefined {
  const base = spendCallPath(MONTH, prefix);
  for (const [path, doc] of db.docs) {
    if (path === base || path.startsWith(`${base}:`)) return { path, doc };
  }
  return undefined;
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const testDir = join(tmpdir(), `gke-spend-${randomBytes(4).toString('hex')}`);
  await fs.mkdir(testDir, { recursive: true });
  try {
    return await fn(testDir);
  } finally {
    await fs.rm(testDir, { recursive: true, force: true });
  }
}

describe('GKE failed pod spend accounting', () => {
  it('settles exact cost and preserves original error when a pod fails after spending', async () => {
    const db = new MemorySpendDb();
    const events = new MemoryEvents();
    const guard = new HfSpendGuard(new DocumentSpendLedger(db), {
      capUsd: 50,
      now: (): Date => DECEMBER,
      events,
    });

    const podLogs = [
      JSON.stringify({ type: 'token_delta', turn: 1, delta: 'Committed fix.' }),
      JSON.stringify({
        type: 'meter',
        turn: 1,
        context_tokens: 40_000,
        context_window: 131072,
        input_tokens: 40_000,
        cached_tokens: 5_000,
        output_tokens: 1_800,
        cost_usd: 0.002763,
        elapsed_s: 12.4,
        line: 'turn 1',
      }),
      'fatal: Authentication failed for https://github.com/iker592/factory.git/',
    ].join('\n');

    const expectedCost = priceModelCall(QWEN, {
      inputTokens: 40_000,
      outputTokens: 1_800,
      cachedInputTokens: 5_000,
    });

    const fetchFn = vi.fn((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      if (method === 'POST' && url.endsWith('/jobs')) {
        return Promise.resolve(jsonResponse({ status: { active: 1 } }, 201));
      }
      if (method === 'GET' && url.includes('/jobs/')) {
        return Promise.resolve(
          jsonResponse({
            status: {
              failed: 1,
              conditions: [
                { type: 'Failed', status: 'True', reason: 'BackoffLimitExceeded', message: 'git push failed' },
              ],
            },
          }),
        );
      }
      if (method === 'GET' && url.includes('/pods?labelSelector=')) {
        return Promise.resolve(
          jsonResponse({
            items: [
              {
                metadata: { name: 'boty-pod-push-fail' },
                status: {
                  containerStatuses: [
                    {
                      name: 'boty-kernel',
                      state: { terminated: { exitCode: 128, reason: 'Error', message: 'git push failed' } },
                    },
                  ],
                },
              },
            ],
          }),
        );
      }
      if (method === 'GET' && url.includes('/pods/boty-pod-push-fail/log')) {
        return Promise.resolve(textResponse(podLogs));
      }
      return Promise.resolve(textResponse('not found', 404));
    });

    const runner = new GkeBotyRunner({
      clusterEndpoint: 'https://gke.test.local',
      pollIntervalMs: 5,
      fetchFn: fetchFn as unknown as typeof fetch,
      getAccessToken: (): Promise<string> => Promise.resolve('fake-token'),
    });
    const runtime = new GkeBotyRuntime({
      runner,
      ticketId: 'ticket-push-fail',
      role: 'builder',
      model: QWEN,
      providerSuffix: ':primeintellect',
    });

    await withTempDir(async testDir => {
      const result = await new DagExecutor({
        repoPath: testDir,
        boardPath: join(testDir, 'board.jsonl'),
        roleRuntimes: new Map([['builder', runtime]]),
        hfSpend: { guard, runId: 'ticket-push-fail' },
      }).execute(singleBuilderDag());

      expect(result.success).toBe(false);
      expect(result.nodeExecutions.get('builder')?.status).toBe('failed');
      expect(result.nodeExecutions.get('builder')?.error).toBe('git push failed');

      const monthDoc = db.docs.get(spendMonthPath(MONTH));
      const callDoc = findCallDoc(db, 'ticket-push-fail:builder:1')?.doc;
      expect(monthDoc?.['totalUsd']).toBeCloseTo(expectedCost, 8);
      expect(callDoc).toMatchObject({
        state: 'settled',
        model: QWEN,
        runId: 'ticket-push-fail',
        inputTokens: 40_000,
        outputTokens: 1_800,
        cachedInputTokens: 5_000,
      });
      expect(callDoc?.['costUsd']).toBeCloseTo(expectedCost, 8);
      expect(events.events.filter(e => e.kind === 'model_call')).toHaveLength(1);
    });
  });

  it('refuses the next call when failed pod spend reaches the cap', async () => {
    const db = new MemorySpendDb();
    const events = new MemoryEvents();
    const failedCost = priceModelCall(QWEN, {
      inputTokens: 40_000,
      outputTokens: 1_800,
      cachedInputTokens: 5_000,
    });
    // Cap equals the failed pod's exact spend: first call's reservation fits
    // (defaultNextCall costs ~$0.00174 < $0.002763), then failed pod settles at
    // $0.002763, leaving $0 remaining so the next call is refused.
    const guard = new HfSpendGuard(new DocumentSpendLedger(db), {
      capUsd: failedCost,
      now: (): Date => DECEMBER,
      events,
    });

    const podLogs = JSON.stringify({
      type: 'meter',
      turn: 1,
      input_tokens: 40_000,
      cached_tokens: 5_000,
      output_tokens: 1_800,
      cost_usd: failedCost,
    });

    let jobPosts = 0;
    const fetchFn = vi.fn((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      if (method === 'POST' && url.endsWith('/jobs')) {
        jobPosts += 1;
        return Promise.resolve(jsonResponse({ status: { active: 1 } }, 201));
      }
      if (method === 'GET' && url.includes('/jobs/')) {
        return Promise.resolve(jsonResponse({ status: { failed: 1 } }));
      }
      if (method === 'GET' && url.includes('/pods?labelSelector=')) {
        return Promise.resolve(
          jsonResponse({
            items: [
              {
                metadata: { name: 'pod-cap' },
                status: { containerStatuses: [{ name: 'boty-kernel', state: { terminated: { exitCode: 1, message: 'git push failed' } } }] },
              },
            ],
          }),
        );
      }
      if (method === 'GET' && url.includes('/pods/pod-cap/log')) {
        return Promise.resolve(textResponse(podLogs));
      }
      return Promise.resolve(textResponse('not found', 404));
    });

    const runner = new GkeBotyRunner({
      clusterEndpoint: 'https://gke.test.local',
      pollIntervalMs: 5,
      fetchFn: fetchFn as unknown as typeof fetch,
      getAccessToken: (): Promise<string> => Promise.resolve('fake-token'),
    });

    await withTempDir(async testDir => {
      const firstRuntime = new GkeBotyRuntime({
        runner,
        ticketId: 'ticket-cap-1',
        role: 'builder',
        model: QWEN,
      });
      const firstResult = await new DagExecutor({
        repoPath: testDir,
        boardPath: join(testDir, 'board1.jsonl'),
        roleRuntimes: new Map([['builder', firstRuntime]]),
        hfSpend: { guard, runId: 'ticket-cap-1' },
      }).execute(singleBuilderDag());

      expect(firstResult.success).toBe(false);
      expect(jobPosts).toBe(1);
      expect(db.docs.get(spendMonthPath(MONTH))?.['totalUsd']).toBeCloseTo(failedCost, 8);

      const secondRuntime = new GkeBotyRuntime({
        runner,
        ticketId: 'ticket-cap-2',
        role: 'builder',
        model: QWEN,
      });
      const secondResult = await new DagExecutor({
        repoPath: testDir,
        boardPath: join(testDir, 'board2.jsonl'),
        roleRuntimes: new Map([['builder', secondRuntime]]),
        hfSpend: { guard, runId: 'ticket-cap-2' },
      }).execute(singleBuilderDag());

      expect(secondResult.success).toBe(false);
      expect(secondResult.stoppedReason).toBe('budget_exceeded');
      expect(secondResult.nodeExecutions.get('builder')?.status).toBe('skipped');
      expect(jobPosts).toBe(1);
    });
  });

  it('on timeout with readable logs, reads logs before deleting job, deletes job, and settles cost', async () => {
    const db = new MemorySpendDb();
    const guard = new HfSpendGuard(new DocumentSpendLedger(db), {
      capUsd: 50,
      now: (): Date => DECEMBER,
    });

    const callOrder: string[] = [];
    const podLogs = JSON.stringify({
      type: 'meter',
      turn: 3,
      input_tokens: 25_000,
      cached_tokens: 2_000,
      output_tokens: 900,
    });
    const expectedCost = priceModelCall(QWEN, {
      inputTokens: 25_000,
      outputTokens: 900,
      cachedInputTokens: 2_000,
    });

    const fetchFn = vi.fn((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      if (method === 'POST' && url.endsWith('/jobs')) {
        callOrder.push('create_job');
        return Promise.resolve(jsonResponse({ status: { active: 1 } }, 201));
      }
      if (method === 'GET' && url.includes('/jobs/')) {
        return Promise.resolve(jsonResponse({ status: { active: 1 } }));
      }
      if (method === 'GET' && url.includes('/pods?labelSelector=')) {
        callOrder.push('list_pods');
        return Promise.resolve(jsonResponse({ items: [{ metadata: { name: 'pod-timeout-logs' } }] }));
      }
      if (method === 'GET' && url.includes('/pods/pod-timeout-logs/log')) {
        callOrder.push('get_logs');
        return Promise.resolve(textResponse(podLogs));
      }
      if (method === 'DELETE' && url.includes('/jobs/')) {
        callOrder.push('delete_job');
        return Promise.resolve(jsonResponse({ status: 'Success' }));
      }
      return Promise.resolve(textResponse('not found', 404));
    });

    const runner = new GkeBotyRunner({
      clusterEndpoint: 'https://gke.test.local',
      pollIntervalMs: 10,
      logReadTimeoutMs: 500,
      fetchFn: fetchFn as unknown as typeof fetch,
      getAccessToken: (): Promise<string> => Promise.resolve('fake-token'),
    });
    const runtime = new GkeBotyRuntime({
      runner,
      ticketId: 'ticket-to-logs',
      role: 'builder',
      model: QWEN,
      timeoutMs: 30,
    });

    await withTempDir(async testDir => {
      const result = await new DagExecutor({
        repoPath: testDir,
        boardPath: join(testDir, 'board.jsonl'),
        roleRuntimes: new Map([['builder', runtime]]),
        hfSpend: { guard, runId: 'ticket-to-logs' },
      }).execute(singleBuilderDag());

      expect(result.success).toBe(false);
      expect(result.nodeExecutions.get('builder')?.status).toBe('failed');
      expect(result.nodeExecutions.get('builder')?.error).toContain('timed out');

      // Logs must be read BEFORE deleting the job
      expect(callOrder.indexOf('get_logs')).toBeGreaterThan(-1);
      expect(callOrder.indexOf('delete_job')).toBeGreaterThan(-1);
      expect(callOrder.indexOf('get_logs')).toBeLessThan(callOrder.indexOf('delete_job'));

      expect(db.docs.get(spendMonthPath(MONTH))?.['totalUsd']).toBeCloseTo(expectedCost, 8);
      expect(findCallDoc(db, 'ticket-to-logs:builder:1')?.doc).toMatchObject({
        state: 'settled',
        inputTokens: 25_000,
        outputTokens: 900,
        cachedInputTokens: 2_000,
      });
    });
  });

  it('on timeout with unreadable or hanging logs, still deletes job and keeps reservation marked unknown', async () => {
    const reservedEstimate = priceModelCall(QWEN, HF_PRICES.defaultNextCall);

    for (const mode of ['error', 'hang'] as const) {
      const db = new MemorySpendDb();
      const guard = new HfSpendGuard(new DocumentSpendLedger(db), {
        capUsd: 50,
        now: (): Date => DECEMBER,
      });
      const deletedUrls: string[] = [];

      const fetchFn = vi.fn((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? 'GET';
        if (method === 'POST' && url.endsWith('/jobs')) {
          return Promise.resolve(jsonResponse({ status: { active: 1 } }, 201));
        }
        if (method === 'GET' && url.includes('/jobs/')) {
          return Promise.resolve(jsonResponse({ status: { active: 1 } }));
        }
        if (method === 'GET' && url.includes('/pods?labelSelector=')) {
          return Promise.resolve(jsonResponse({ items: [{ metadata: { name: 'pod-unreadable' } }] }));
        }
        if (method === 'GET' && url.includes('/pods/pod-unreadable/log')) {
          if (mode === 'error') {
            return Promise.reject(new Error('log stream unavailable'));
          }
          return new Promise<Response>(() => {
            // Never resolves; bounded wait must abort and proceed to deleteJob
          });
        }
        if (method === 'DELETE' && url.includes('/jobs/')) {
          deletedUrls.push(url);
          return Promise.resolve(jsonResponse({ status: 'Success' }));
        }
        return Promise.resolve(textResponse('not found', 404));
      });

      const runner = new GkeBotyRunner({
        clusterEndpoint: 'https://gke.test.local',
        pollIntervalMs: 10,
        logReadTimeoutMs: 40,
        fetchFn: fetchFn as unknown as typeof fetch,
        getAccessToken: (): Promise<string> => Promise.resolve('fake-token'),
      });
      const runtime = new GkeBotyRuntime({
        runner,
        ticketId: `ticket-to-${mode}`,
        role: 'builder',
        model: QWEN,
        timeoutMs: 25,
      });

      await withTempDir(async testDir => {
        const result = await new DagExecutor({
          repoPath: testDir,
          boardPath: join(testDir, 'board.jsonl'),
          roleRuntimes: new Map([['builder', runtime]]),
          hfSpend: { guard, runId: `ticket-to-${mode}` },
        }).execute(singleBuilderDag());

        expect(result.success).toBe(false);
        expect(result.nodeExecutions.get('builder')?.status).toBe('failed');
        expect(result.nodeExecutions.get('builder')?.error).toContain('timed out');
        expect(deletedUrls).toHaveLength(1);

        expect(db.docs.get(spendMonthPath(MONTH))?.['totalUsd']).toBeCloseTo(reservedEstimate, 8);
        expect(findCallDoc(db, `ticket-to-${mode}:builder:1`)?.doc).toMatchObject({
          state: 'reserved',
          usageUnknown: true,
          reservedUsd: reservedEstimate,
        });
      });
    }
  });

  it('releases reservation when job creation is rejected (pod never ran)', async () => {
    const db = new MemorySpendDb();
    const guard = new HfSpendGuard(new DocumentSpendLedger(db), {
      capUsd: 50,
      now: (): Date => DECEMBER,
    });

    const fetchFn = vi.fn((): Promise<Response> =>
      Promise.resolve(textResponse('Forbidden: quota exceeded', 403)),
    );

    const runner = new GkeBotyRunner({
      clusterEndpoint: 'https://gke.test.local',
      fetchFn: fetchFn as unknown as typeof fetch,
      getAccessToken: (): Promise<string> => Promise.resolve('fake-token'),
    });
    const runtime = new GkeBotyRuntime({
      runner,
      ticketId: 'ticket-403',
      role: 'builder',
      model: QWEN,
    });

    await withTempDir(async testDir => {
      const result = await new DagExecutor({
        repoPath: testDir,
        boardPath: join(testDir, 'board.jsonl'),
        roleRuntimes: new Map([['builder', runtime]]),
        hfSpend: { guard, runId: 'ticket-403' },
      }).execute(singleBuilderDag());

      expect(result.success).toBe(false);
      expect(result.nodeExecutions.get('builder')?.status).toBe('failed');
      expect(result.nodeExecutions.get('builder')?.error).toContain('Kubernetes create Job failed (403)');

      expect(db.docs.get(spendMonthPath(MONTH))?.['totalUsd']).toBeCloseTo(0, 8);
      expect(findCallDoc(db, 'ticket-403:builder:1')).toBeUndefined();
    });
  });

  it('keeps reservation counted and marked unknown when a pod may have run without meter output', async () => {
    const db = new MemorySpendDb();
    const reservedEstimate = priceModelCall(QWEN, HF_PRICES.defaultNextCall);
    const guard = new HfSpendGuard(new DocumentSpendLedger(db), {
      capUsd: reservedEstimate,
      now: (): Date => DECEMBER,
    });

    const fetchFn = vi.fn((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      if (method === 'POST' && url.endsWith('/jobs')) {
        return Promise.resolve(jsonResponse({ status: { active: 1 } }, 201));
      }
      if (method === 'GET' && url.includes('/jobs/')) {
        return Promise.resolve(jsonResponse({ status: { failed: 1 } }));
      }
      if (method === 'GET' && url.includes('/pods?labelSelector=')) {
        return Promise.resolve(
          jsonResponse({
            items: [
              {
                metadata: { name: 'pod-oom' },
                status: { containerStatuses: [{ name: 'boty-kernel', state: { terminated: { exitCode: 137, reason: 'OOMKilled' } } }] },
              },
            ],
          }),
        );
      }
      if (method === 'GET' && url.includes('/pods/pod-oom/log')) {
        return Promise.resolve(textResponse('Killed\n'));
      }
      return Promise.resolve(textResponse('not found', 404));
    });

    const runner = new GkeBotyRunner({
      clusterEndpoint: 'https://gke.test.local',
      pollIntervalMs: 5,
      fetchFn: fetchFn as unknown as typeof fetch,
      getAccessToken: (): Promise<string> => Promise.resolve('fake-token'),
    });
    const runtime = new GkeBotyRuntime({
      runner,
      ticketId: 'ticket-oom',
      role: 'builder',
      model: QWEN,
    });

    await withTempDir(async testDir => {
      const result = await new DagExecutor({
        repoPath: testDir,
        boardPath: join(testDir, 'board.jsonl'),
        roleRuntimes: new Map([['builder', runtime]]),
        hfSpend: { guard, runId: 'ticket-oom' },
      }).execute(singleBuilderDag());

      expect(result.success).toBe(false);
      expect(result.nodeExecutions.get('builder')?.status).toBe('failed');
      expect(result.nodeExecutions.get('builder')?.error).toBe('OOMKilled');

      expect(db.docs.get(spendMonthPath(MONTH))?.['totalUsd']).toBeCloseTo(reservedEstimate, 8);
      const oomCall = findCallDoc(db, 'ticket-oom:builder:1');
      expect(oomCall?.doc).toMatchObject({
        state: 'reserved',
        usageUnknown: true,
        usageUnknownReason: 'gke_job_failed_without_meter',
        reservedUsd: reservedEstimate,
      });

      // Calling releaseCall afterwards must not delete an unknown-usage reservation
      await guard.releaseCall(oomCall?.path.split('/').pop() ?? 'ticket-oom:builder:1');
      expect(db.docs.get(spendMonthPath(MONTH))?.['totalUsd']).toBeCloseTo(reservedEstimate, 8);

      // The kept reservation still counts against the cap for subsequent calls
      const nextDecision = await guard.decide({ model: QWEN, ...HF_PRICES.defaultNextCall });
      expect(nextDecision.allowed).toBe(false);
    });
  });

  it('keeps success path unchanged with no double settlement', async () => {
    const db = new MemorySpendDb();
    const events = new MemoryEvents();
    const guard = new HfSpendGuard(new DocumentSpendLedger(db), {
      capUsd: 50,
      now: (): Date => DECEMBER,
      events,
    });
    const finishSpy = vi.spyOn(guard, 'finishCall');

    const podLogs = [
      JSON.stringify({ type: 'token_delta', turn: 1, delta: 'All done.' }),
      JSON.stringify({
        type: 'meter',
        turn: 1,
        input_tokens: 10_000,
        cached_tokens: 1_000,
        output_tokens: 500,
      }),
      JSON.stringify({ type: 'done', stop_reason: 'completed', turns: 1 }),
    ].join('\n');
    const expectedCost = priceModelCall(QWEN, {
      inputTokens: 10_000,
      outputTokens: 500,
      cachedInputTokens: 1_000,
    });

    const fetchFn = vi.fn((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      if (method === 'POST' && url.endsWith('/jobs')) {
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
                metadata: { name: 'pod-ok' },
                status: { containerStatuses: [{ name: 'boty-kernel', state: { terminated: { exitCode: 0 } } }] },
              },
            ],
          }),
        );
      }
      if (method === 'GET' && url.includes('/pods/pod-ok/log')) {
        return Promise.resolve(textResponse(podLogs));
      }
      return Promise.resolve(textResponse('not found', 404));
    });

    const runner = new GkeBotyRunner({
      clusterEndpoint: 'https://gke.test.local',
      pollIntervalMs: 5,
      fetchFn: fetchFn as unknown as typeof fetch,
      getAccessToken: (): Promise<string> => Promise.resolve('fake-token'),
    });
    const runtime = new GkeBotyRuntime({
      runner,
      ticketId: 'ticket-ok',
      role: 'builder',
      model: QWEN,
    });

    await withTempDir(async testDir => {
      const result = await new DagExecutor({
        repoPath: testDir,
        boardPath: join(testDir, 'board.jsonl'),
        roleRuntimes: new Map([['builder', runtime]]),
        hfSpend: { guard, runId: 'ticket-ok' },
      }).execute(singleBuilderDag());

      expect(result.success).toBe(true);
      expect(result.nodeExecutions.get('builder')?.status).toBe('success');
      expect(result.nodeExecutions.get('builder')?.output).toBe('All done.');
      expect(finishSpy).toHaveBeenCalledTimes(1);
      expect(events.events.filter(e => e.kind === 'model_call')).toHaveLength(1);
      expect(db.docs.get(spendMonthPath(MONTH))?.['totalUsd']).toBeCloseTo(expectedCost, 8);
      expect(findCallDoc(db, 'ticket-ok:builder:1')?.doc).toMatchObject({
        state: 'settled',
        inputTokens: 10_000,
        outputTokens: 500,
        cachedInputTokens: 1_000,
      });
    });
  });

  it('does not hide the original pod error if settlement fails', async () => {
    const db = new MemorySpendDb();
    const guard = new HfSpendGuard(new DocumentSpendLedger(db), {
      capUsd: 50,
      now: (): Date => DECEMBER,
    });
    vi.spyOn(guard, 'finishCall').mockRejectedValueOnce(new Error('firestore unavailable'));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const podLogs = JSON.stringify({
      type: 'meter',
      turn: 1,
      input_tokens: 5_000,
      cached_tokens: 0,
      output_tokens: 200,
    });

    const fetchFn = vi.fn((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      if (method === 'POST' && url.endsWith('/jobs')) {
        return Promise.resolve(jsonResponse({ status: { active: 1 } }, 201));
      }
      if (method === 'GET' && url.includes('/jobs/')) {
        return Promise.resolve(jsonResponse({ status: { failed: 1 } }));
      }
      if (method === 'GET' && url.includes('/pods?labelSelector=')) {
        return Promise.resolve(
          jsonResponse({
            items: [
              {
                metadata: { name: 'pod-settle-err' },
                status: { containerStatuses: [{ name: 'boty-kernel', state: { terminated: { exitCode: 1, message: 'original pod failure' } } }] },
              },
            ],
          }),
        );
      }
      if (method === 'GET' && url.includes('/pods/pod-settle-err/log')) {
        return Promise.resolve(textResponse(podLogs));
      }
      return Promise.resolve(textResponse('not found', 404));
    });

    const runner = new GkeBotyRunner({
      clusterEndpoint: 'https://gke.test.local',
      pollIntervalMs: 5,
      fetchFn: fetchFn as unknown as typeof fetch,
      getAccessToken: (): Promise<string> => Promise.resolve('fake-token'),
    });
    const runtime = new GkeBotyRuntime({
      runner,
      ticketId: 'ticket-settle-err',
      role: 'builder',
      model: QWEN,
    });

    try {
      await withTempDir(async testDir => {
        const result = await new DagExecutor({
          repoPath: testDir,
          boardPath: join(testDir, 'board.jsonl'),
          roleRuntimes: new Map([['builder', runtime]]),
          hfSpend: { guard, runId: 'ticket-settle-err' },
        }).execute(singleBuilderDag());

        expect(result.success).toBe(false);
        expect(result.nodeExecutions.get('builder')?.status).toBe('failed');
        expect(result.nodeExecutions.get('builder')?.error).toBe('original pod failure');
      });
    } finally {
      errSpy.mockRestore();
    }
  });
});
