import { describe, expect, it, vi } from 'vitest';
import {
  BOTY_NON_ROOT_UID,
  GkeBotyRunner,
  GkeBotyRuntime,
  buildBotyJobManifest,
  parseBotyKernelLogs,
  resolveGkeBotyConfig,
  sanitizeK8sName,
} from '../packages/sdk/src/gke-boty-runner.js';
import {
  createTicketRoleRuntimes,
  readBotyExecutionMode,
} from '../packages/sdk/src/ticket-runner.js';
import { HfSpendGuard } from '../packages/sdk/src/hf-spend.js';
import { DocumentSpendLedger, MemorySpendDb } from '../packages/sdk/src/spend-ledger.js';
import { HF_PRICES } from '../packages/sdk/src/hf-prices.js';
import { productionDeps, runTicket } from '../packages/cli/src/run-ticket.js';
import type { BoardEvent, EventSink, StreamChunk, TranscriptStore } from '../packages/sdk/src/storage.js';
import type { RunStore, RunSummaryDoc } from '../packages/sdk/src/storage-gcp.js';
import { promises as fs } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomBytes } from 'crypto';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function textResponse(body: string, status = 200): Response {
  return new Response(body, { status });
}

function sampleKernelLogs(): string {
  return [
    JSON.stringify({ type: 'token_delta', turn: 1, delta: 'Implemented ' }),
    JSON.stringify({ type: 'token_delta', turn: 1, delta: 'BOTY-3 cleanly.' }),
    JSON.stringify({
      type: 'meter',
      turn: 1,
      context_tokens: 1200,
      context_window: 131072,
      input_tokens: 1200,
      cached_tokens: 300,
      output_tokens: 250,
      cost_usd: 0.0012,
      elapsed_s: 2.1,
      line: 'turn 1',
    }),
    JSON.stringify({
      type: 'done',
      stop_reason: 'completed',
      turns: 1,
      total_cost_usd: 0.0012,
      result_path: '/sessions/run/result.md',
    }),
  ].join('\n');
}

describe('GKE boty job manifest & log parsing', () => {
  it('sanitizes arbitrary ticket/role names to valid DNS-1123 segments', () => {
    expect(sanitizeK8sName('BOTY_3/Ticket#42')).toBe('boty-3-ticket-42');
    expect(sanitizeK8sName('---')).toBe('boty');
    expect(sanitizeK8sName('a'.repeat(100), 20)).toHaveLength(20);
  });

  it('builds an Autopilot-compliant non-root batch/v1 Job manifest', () => {
    const cfg = resolveGkeBotyConfig({
      namespace: 'boty',
      image: 'us-east1-docker.pkg.dev/iker-factory/factory/boty-kernel:abc123',
      cpu: '1',
      memory: '2Gi',
      ephemeralStorage: '4Gi',
    });
    const manifest = buildBotyJobManifest(
      'boty-t1-builder-a1b2c3',
      {
        ticketId: 'T-1',
        role: 'builder',
        task: 'Fix the bug',
        model: 'Qwen/Qwen4-35B-A3B',
        timeoutMs: 120_000,
      },
      cfg,
    );

    expect(manifest.apiVersion).toBe('batch/v1');
    expect(manifest.kind).toBe('Job');
    expect(manifest.metadata.namespace).toBe('boty');
    expect(manifest.spec.backoffLimit).toBe(0);
    expect(manifest.spec.ttlSecondsAfterFinished).toBe(600);
    expect(manifest.spec.activeDeadlineSeconds).toBe(120);

    const podSpec = manifest.spec.template.spec;
    expect(podSpec.restartPolicy).toBe('Never');
    expect(podSpec.securityContext).toEqual({
      runAsNonRoot: true,
      runAsUser: BOTY_NON_ROOT_UID,
      runAsGroup: BOTY_NON_ROOT_UID,
      fsGroup: BOTY_NON_ROOT_UID,
      seccompProfile: { type: 'RuntimeDefault' },
    });

    const container = podSpec.containers[0];
    expect(container).toBeDefined();
    expect(container?.image).toBe(cfg.image);
    expect(container?.securityContext.allowPrivilegeEscalation).toBe(false);
    expect(container?.securityContext.capabilities.drop).toEqual(['ALL']);
    expect(container?.resources.requests).toEqual({
      cpu: '1',
      memory: '2Gi',
      'ephemeral-storage': '4Gi',
    });
    expect(container?.resources.limits).toEqual(container?.resources.requests);
    expect(container?.env.find(e => e.name === 'BOTY_TASK')?.value).toBe('Fix the bug');
  });

  it('parses JSONL KernelEvent stdout into output, usage, and metadata', () => {
    const parsed = parseBotyKernelLogs(sampleKernelLogs());
    expect(parsed.output).toBe('Implemented BOTY-3 cleanly.');
    expect(parsed.usage).toEqual({
      promptTokens: 1200,
      completionTokens: 250,
      cachedTokens: 300,
      totalTokens: 1450,
    });
    expect(parsed.stopReason).toBe('completed');
    expect(parsed.turns).toBe(1);
    expect(parsed.totalCostUsd).toBe(0.0012);
  });
});

describe('GkeBotyRunner Kubernetes API lifecycle', () => {
  it('creates a job, polls until succeeded, and returns logs + parsed usage', async () => {
    let pollCount = 0;
    const calls: Array<{ url: string; method: string }> = [];

    const fetchFn = vi.fn((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      calls.push({ url, method });

      if (method === 'POST' && url.endsWith('/apis/batch/v1/namespaces/boty/jobs')) {
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
          metadata: { name: string };
        };
        return Promise.resolve(jsonResponse({ metadata: { name: body.metadata.name }, status: { active: 1 } }, 201));
      }
      if (method === 'GET' && url.includes('/apis/batch/v1/namespaces/boty/jobs/')) {
        pollCount += 1;
        if (pollCount < 2) {
          return Promise.resolve(jsonResponse({ status: { active: 1 } }));
        }
        return Promise.resolve(jsonResponse({ status: { succeeded: 1 } }));
      }
      if (method === 'GET' && url.includes('/api/v1/namespaces/boty/pods?labelSelector=')) {
        return Promise.resolve(
          jsonResponse({
            items: [
              {
                metadata: { name: 'boty-pod-1' },
                status: {
                  containerStatuses: [
                    { name: 'boty-kernel', state: { terminated: { exitCode: 0, reason: 'Completed' } } },
                  ],
                },
              },
            ],
          }),
        );
      }
      if (method === 'GET' && url.includes('/api/v1/namespaces/boty/pods/boty-pod-1/log')) {
        return Promise.resolve(textResponse(sampleKernelLogs()));
      }
      return Promise.resolve(textResponse('not found', 404));
    });

    const runner = new GkeBotyRunner({
      clusterEndpoint: 'https://gke.test.local',
      namespace: 'boty',
      pollIntervalMs: 5,
      fetchFn: fetchFn as unknown as typeof fetch,
      getAccessToken: (): Promise<string> => Promise.resolve('fake-gcp-token'),
    });

    const result = await runner.runJob({
      ticketId: 'BOTY-3',
      role: 'builder',
      task: 'Run tests',
      timeoutMs: 5_000,
    });

    expect(result.status).toBe('succeeded');
    expect(result.exitCode).toBe(0);
    expect(result.output).toBe('Implemented BOTY-3 cleanly.');
    expect(result.usage.totalTokens).toBe(1450);
    expect(pollCount).toBe(2);
    expect(calls[0]?.method).toBe('POST');
  });

  it('auto-discovers cluster endpoint from GKE Container API when omitted', async () => {
    const fetchFn = vi.fn((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';

      if (url.startsWith('https://container.googleapis.com/v1/projects/iker-factory/locations/us-east1/clusters/boty-cluster')) {
        return Promise.resolve(
          jsonResponse({
            endpoint: '34.10.20.30',
            masterAuth: { clusterCaCertificate: Buffer.from('FAKE-CA').toString('base64') },
          }),
        );
      }
      if (method === 'POST' && url === 'https://34.10.20.30/apis/batch/v1/namespaces/boty/jobs') {
        return Promise.resolve(jsonResponse({ status: { active: 1 } }, 201));
      }
      if (method === 'GET' && url.startsWith('https://34.10.20.30/apis/batch/v1/namespaces/boty/jobs/')) {
        return Promise.resolve(jsonResponse({ status: { succeeded: 1 } }));
      }
      if (method === 'GET' && url.includes('/pods?labelSelector=')) {
        return Promise.resolve(jsonResponse({ items: [] }));
      }
      return Promise.resolve(textResponse('unexpected', 500));
    });

    const runner = new GkeBotyRunner({
      pollIntervalMs: 5,
      fetchFn: fetchFn as unknown as typeof fetch,
      getAccessToken: (): Promise<string> => Promise.resolve('token-123'),
    });

    const result = await runner.runJob({
      ticketId: 'disc-1',
      role: 'verifier',
      task: 'Verify build',
    });

    expect(result.status).toBe('succeeded');
    expect(fetchFn).toHaveBeenCalledWith(
      'https://container.googleapis.com/v1/projects/iker-factory/locations/us-east1/clusters/boty-cluster',
      expect.objectContaining({ headers: { Authorization: 'Bearer token-123' } }),
    );
  });

  it('surfaces pod exit code and error message when the Job fails', async () => {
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
                { type: 'Failed', status: 'True', reason: 'BackoffLimitExceeded', message: 'Job has reached the specified backoff limit' },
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
                metadata: { name: 'boty-pod-fail' },
                status: {
                  containerStatuses: [
                    { name: 'boty-kernel', state: { terminated: { exitCode: 2, reason: 'Error' } } },
                  ],
                },
              },
            ],
          }),
        );
      }
      if (method === 'GET' && url.includes('/pods/boty-pod-fail/log')) {
        return Promise.resolve(
          textResponse(JSON.stringify({ type: 'error', message: 'provider returned 500' })),
        );
      }
      return Promise.resolve(textResponse('not found', 404));
    });

    const runner = new GkeBotyRunner({
      clusterEndpoint: 'https://gke.test.local',
      pollIntervalMs: 5,
      fetchFn: fetchFn as unknown as typeof fetch,
      getAccessToken: (): Promise<string> => Promise.resolve('fake-token'),
    });

    const result = await runner.runJob({
      ticketId: 'fail-1',
      role: 'builder',
      task: 'Broken task',
    });

    expect(result.status).toBe('failed');
    expect(result.exitCode).toBe(2);
    expect(result.error).toBe('provider returned 500');
  });

  it('deletes the Job on timeout and returns timed_out', async () => {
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
      if (method === 'DELETE' && url.includes('/jobs/')) {
        deletedUrls.push(url);
        return Promise.resolve(jsonResponse({ status: 'Success' }));
      }
      return Promise.resolve(textResponse('not found', 404));
    });

    const runner = new GkeBotyRunner({
      clusterEndpoint: 'https://gke.test.local',
      pollIntervalMs: 10,
      fetchFn: fetchFn as unknown as typeof fetch,
      getAccessToken: (): Promise<string> => Promise.resolve('fake-token'),
    });

    const result = await runner.runJob({
      ticketId: 'slow-1',
      role: 'builder',
      task: 'Hang forever',
      timeoutMs: 30,
    });

    expect(result.status).toBe('timed_out');
    expect(result.error).toContain('timed out');
    expect(deletedUrls).toHaveLength(1);
    expect(deletedUrls[0]).toContain('propagationPolicy=Background');
  });

  it('surfaces Kubernetes API errors on job creation', async () => {
    const fetchFn = vi.fn((): Promise<Response> =>
      Promise.resolve(textResponse('Forbidden: cannot create jobs', 403)),
    );

    const runner = new GkeBotyRunner({
      clusterEndpoint: 'https://gke.test.local',
      fetchFn: fetchFn as unknown as typeof fetch,
      getAccessToken: (): Promise<string> => Promise.resolve('fake-token'),
    });

    await expect(
      runner.runJob({ ticketId: 'err-1', role: 'builder', task: 'Do work' }),
    ).rejects.toThrow(/Kubernetes create Job failed \(403\)/);
  });
});

describe('BOTY_EXECUTION_MODE=gke wiring', () => {
  it('defaults to local and switches to gke when BOTY_EXECUTION_MODE=gke', () => {
    expect(readBotyExecutionMode({})).toBe('local');
    expect(readBotyExecutionMode({ BOTY_EXECUTION_MODE: 'local' })).toBe('local');
    expect(readBotyExecutionMode({ BOTY_EXECUTION_MODE: 'gke' })).toBe('gke');
    expect(readBotyExecutionMode({ BOTY_EXECUTION_MODE: ' GKE ' })).toBe('gke');
  });

  it('createTicketRoleRuntimes creates GkeBotyRuntime instances in gke mode', () => {
    const runner = new GkeBotyRunner({ clusterEndpoint: 'https://gke.test.local' });
    const runtimes = createTicketRoleRuntimes('ticket-gke', {
      executionMode: 'gke',
      gkeRunner: runner,
    });

    expect(runtimes.get('builder')).toBeInstanceOf(GkeBotyRuntime);
    expect(runtimes.get('verifier')).toBeInstanceOf(GkeBotyRuntime);
    expect(runtimes.get('reviewer')).toBeInstanceOf(GkeBotyRuntime);
    expect(runtimes.get('builder')?.getName()).toBe('gke-boty');
  });

  it('runs a full ticket DAG via productionDeps when BOTY_EXECUTION_MODE=gke', async () => {
    const testDir = join(tmpdir(), `gke-run-ticket-${randomBytes(4).toString('hex')}`);
    await fs.mkdir(testDir, { recursive: true });

    const originalEnv = process.env;
    process.env = {
      ...originalEnv,
      BOTY_EXECUTION_MODE: 'gke',
      GKE_CLUSTER_ENDPOINT: 'https://gke.test.local',
      BOARD_PATH: join(testDir, 'board.jsonl'),
      REPO_PATH: testDir,
    };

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
        return Promise.resolve(textResponse(sampleKernelLogs()));
      }
      return Promise.resolve(textResponse('not found', 404));
    });

    const events: BoardEvent[] = [];
    const eventSink: EventSink = {
      append: e => {
        events.push(e);
        return Promise.resolve();
      },
      read: () => Promise.resolve(events),
    };
    const runs = new Map<string, RunSummaryDoc>();
    const runStore: RunStore = {
      upsertRun: (id, data) => {
        runs.set(id, { ...runs.get(id), ...data } as RunSummaryDoc);
        return Promise.resolve();
      },
    };
    const transcripts = new Map<string, unknown>();
    const transcriptStore: TranscriptStore = {
      putChunk: (_c: StreamChunk) => Promise.resolve(),
      getChunks: () => Promise.resolve([]),
      putResult: (runId, nodeId, res) => {
        transcripts.set(`${runId}/${nodeId}`, res);
        return Promise.resolve();
      },
      getResult: (runId, nodeId) => Promise.resolve(transcripts.get(`${runId}/${nodeId}`) ?? null),
    };

    const gkeRunner = new GkeBotyRunner({
      clusterEndpoint: 'https://gke.test.local',
      pollIntervalMs: 5,
      fetchFn: fetchFn as unknown as typeof fetch,
      getAccessToken: (): Promise<string> => Promise.resolve('fake-token'),
    });

    try {
      const deps = await productionDeps('ticket-gke-e2e', {
        createRunPersistence: () => Promise.resolve({ eventSink, runStore }),
        createTranscriptStore: () => Promise.resolve(transcriptStore),
        createGuard: () =>
          Promise.resolve({
            guard: new HfSpendGuard(new DocumentSpendLedger(new MemorySpendDb()), {
              capUsd: 50,
              events: eventSink,
            }),
            nextCall: { model: 'Qwen/Qwen4-35B-A3B', ...HF_PRICES.defaultNextCall },
          }),
        createRoleRuntimes: id =>
          createTicketRoleRuntimes(id, { executionMode: 'gke', gkeRunner }),
      });

      const result = await runTicket('ticket-gke-e2e', deps);
      expect(result).toEqual({ started: true, ticketId: 'ticket-gke-e2e', success: true });
      expect(runs.get('ticket-gke-e2e')?.status).toBe('passed');
      expect(transcripts.has('ticket-gke-e2e/builder')).toBe(true);
      expect(transcripts.has('ticket-gke-e2e/verifier')).toBe(true);
      expect(transcripts.has('ticket-gke-e2e/reviewer')).toBe(true);
    } finally {
      process.env = originalEnv;
      await fs.rm(testDir, { recursive: true, force: true });
    }
  });
});
