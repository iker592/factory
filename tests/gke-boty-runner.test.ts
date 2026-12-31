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
  buildTicketDagFromTicket,
  createTicketRoleRuntimes,
  ensureGitHubPullRequest,
  readBotyExecutionMode,
  resolveTicketRepo,
  ticketBranchName,
} from '../packages/sdk/src/ticket-runner.js';
import { DagValidator } from '../packages/sdk/src/dag-validator.js';
import { DagExecutor } from '../packages/sdk/src/dag-executor.js';
import { HfSpendGuard } from '../packages/sdk/src/hf-spend.js';
import { DocumentSpendLedger, MemorySpendDb } from '../packages/sdk/src/spend-ledger.js';
import { HF_PRICES } from '../packages/sdk/src/hf-prices.js';
import { REQUIRED_CI_CHECKS } from '../packages/sdk/src/verify-gate.js';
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
        maxCostUsd: 0.25,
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
    expect(container?.env.find(e => e.name === 'GITHUB_TOKEN')).toBeUndefined();
    expect(container?.env.find(e => e.name === 'BOTY_REPO')).toBeUndefined();
    expect(container?.args[0]).toBe(
      'printf "%s" "$BOTY_TASK" > /sessions/task.md && exec boty-kernel run --session /sessions/run --workdir /workspace --config "$BOTY_CONFIG" --task /sessions/task.md',
    );
  });

  it('adds git workspace clone, GIT_ASKPASS, branch checkout, commit, and push when repo and branch are set', () => {
    const cfg = resolveGkeBotyConfig({
      namespace: 'boty',
      hfSecretName: 'boty-secrets',
    });
    const manifest = buildBotyJobManifest(
      'boty-t2-builder-deadbe',
      {
        ticketId: 'T-2',
        role: 'builder',
        task: 'Implement feature',
        model: 'Qwen/Qwen4-35B-A3B:primeintellect',
        maxCostUsd: 0.25,
        repo: 'iker592/factory',
        branch: 'boty/ticket-t-2',
      },
      cfg,
    );

    const container = manifest.spec.template.spec.containers[0];
    expect(container).toBeDefined();
    expect(container?.env.find(e => e.name === 'BOTY_REPO')?.value).toBe('iker592/factory');
    expect(container?.env.find(e => e.name === 'BOTY_BRANCH')?.value).toBe('boty/ticket-t-2');
    expect(container?.env.find(e => e.name === 'BOTY_BASE_BRANCH')?.value).toBe('main');
    expect(container?.env.find(e => e.name === 'GITHUB_TOKEN')).toEqual({
      name: 'GITHUB_TOKEN',
      valueFrom: {
        secretKeyRef: {
          name: 'boty-secrets',
          key: 'GITHUB_TOKEN',
          optional: true,
        },
      },
    });

    const script = container?.args[0] ?? '';
    expect(script).toContain('GIT_ASKPASS');
    expect(script).toContain('git config --global user.name "boty[bot]"');
    expect(script).toContain('git config --global user.email "boty@iker.factory"');
    expect(script).toContain('git clone "https://github.com/${BOTY_REPO}.git" /workspace');
    expect(script).not.toContain('https://${GITHUB_TOKEN}');
    expect(script).toContain('git checkout -B "$BOTY_BRANCH" "origin/${BOTY_BRANCH}"');
    expect(script).toContain('git checkout -b "$BOTY_BRANCH" "origin/${BOTY_BASE_BRANCH}"');
    expect(script).toContain('boty-kernel run --session /sessions/run --workdir /workspace --config "$BOTY_CONFIG" --task /sessions/task.md');
    expect(script).toContain('git commit -m "boty: ${BOTY_TICKET_ID} (${BOTY_ROLE})"');
    expect(script).toContain('git push -u origin "$BOTY_BRANCH"');
    // The container script must exit cleanly right after the push: a stray
    // child process holding stdout open would keep the pod alive forever.
    expect(script.trimEnd().endsWith('exit 0')).toBe(true);
    expect(script.indexOf('git push -u origin "$BOTY_BRANCH"')).toBeLessThan(
      script.lastIndexOf('exit 0'),
    );
  });

  it('respects custom baseBranch and githubSecretName in buildBotyJobManifest', () => {
    const cfg = resolveGkeBotyConfig({ hfSecretName: 'boty-secrets' });
    const manifest = buildBotyJobManifest(
      'boty-t3-verifier-112233',
      {
        ticketId: 'T-3',
        role: 'verifier',
        task: 'Verify feature',
        maxCostUsd: 0.25,
        repo: 'iker592/factory',
        branch: 'boty/ticket-t-3',
        baseBranch: 'develop',
        githubSecretName: 'custom-gh-secret',
      },
      cfg,
    );

    const container = manifest.spec.template.spec.containers[0];
    expect(container?.env.find(e => e.name === 'BOTY_BASE_BRANCH')?.value).toBe('develop');
    expect(container?.env.find(e => e.name === 'GITHUB_TOKEN')?.valueFrom?.secretKeyRef.name).toBe(
      'custom-gh-secret',
    );
  });

  it('carries mode in BOTY_CONFIG: standard by default, freehand when BOTY_MODE=freehand', () => {
    const cfg = resolveGkeBotyConfig({ hfSecretName: 'boty-secrets' });
    const req = {
      ticketId: 'T-4',
      role: 'builder',
      task: 'Fix the bug',
      maxCostUsd: 0.25,
    };
    const previous = process.env['BOTY_MODE'];
    const readMode = (): unknown => {
      const manifest = buildBotyJobManifest('boty-t4-builder-aabbcc', req, cfg);
      const env = manifest.spec.template.spec.containers[0]?.env ?? [];
      const parsed = JSON.parse(env.find(e => e.name === 'BOTY_CONFIG')?.value ?? '{}') as {
        mode?: unknown;
      };
      return parsed.mode;
    };
    try {
      delete process.env['BOTY_MODE'];
      expect(readMode()).toBe('standard');
      process.env['BOTY_MODE'] = 'freehand';
      expect(readMode()).toBe('freehand');
      process.env['BOTY_MODE'] = 'standard';
      expect(readMode()).toBe('standard');
    } finally {
      if (previous === undefined) delete process.env['BOTY_MODE'];
      else process.env['BOTY_MODE'] = previous;
    }
  });

  it('rejects an invalid BOTY_MODE before any pod is created', async () => {
    const createCalls: string[] = [];
    const fetchFn = vi.fn((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      if (method === 'POST') createCalls.push(url);
      return Promise.resolve(textResponse('unexpected call', 500));
    });
    const runner = new GkeBotyRunner({
      clusterEndpoint: 'https://gke.test.local',
      pollIntervalMs: 5,
      fetchFn: fetchFn as unknown as typeof fetch,
      getAccessToken: (): Promise<string> => Promise.resolve('fake-token'),
    });

    const previous = process.env['BOTY_MODE'];
    try {
      for (const bad of ['', '   ', 'bogus', 'standrad']) {
        process.env['BOTY_MODE'] = bad;
        await expect(
          runner.runJob({
            ticketId: 'T-5',
            role: 'builder',
            task: 'Fix the bug',
            maxCostUsd: 0.25,
          }),
        ).rejects.toThrow(/BOTY_MODE/);
      }
    } finally {
      if (previous === undefined) delete process.env['BOTY_MODE'];
      else process.env['BOTY_MODE'] = previous;
    }
    expect(createCalls).toEqual([]);
    expect(fetchFn).not.toHaveBeenCalled();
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
      maxCostUsd: 0.25,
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
      maxCostUsd: 0.25,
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
      maxCostUsd: 0.25,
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
      maxCostUsd: 0.25,
      timeoutMs: 30,
    });

    expect(result.status).toBe('timed_out');
    expect(result.error).toContain('timed out');
    expect(deletedUrls).toHaveLength(1);
    expect(deletedUrls[0]).toContain('propagationPolicy=Background');
  });

  it('aborts a hanging builder via its signal, deletes the Job, and leaves no dangling timers', async () => {
    const deletedUrls: string[] = [];
    const fetchFn = vi.fn((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';

      if (method === 'POST' && url.endsWith('/jobs')) {
        return Promise.resolve(jsonResponse({ status: { active: 1 } }, 201));
      }
      if (method === 'GET' && url.includes('/jobs/')) {
        // The builder hangs forever: the Job never leaves the active state.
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
      pollIntervalMs: 5,
      fetchFn: fetchFn as unknown as typeof fetch,
      getAccessToken: (): Promise<string> => Promise.resolve('fake-token'),
    });

    const controller = new AbortController();
    const pending = runner.runJob({
      ticketId: 'hang-1',
      role: 'builder',
      task: 'Hang forever',
      maxCostUsd: 0.25,
      timeoutMs: 60_000,
      signal: controller.signal,
    });
    // Abort while the poll loop is sleeping between polls.
    setTimeout(() => controller.abort(), 20);

    const result = await pending;

    expect(result.status).toBe('timed_out');
    expect(result.error).toContain('aborted');
    expect(deletedUrls).toHaveLength(1);
    expect(deletedUrls[0]).toContain('propagationPolicy=Background');
    // No dangling poll timer: the abort cleared the sleep handle, so the
    // process has nothing left scheduled for this Job.
    const activeTimers = process
      .getActiveResourcesInfo()
      .filter((name) => name === 'Timeout').length;
    expect(activeTimers).toBeLessThanOrEqual(1);
  });

  it('does NOT settle partial usage when DELETE fails and the Job is still alive', async () => {
    const db = new MemorySpendDb();
    const guard = new HfSpendGuard(new DocumentSpendLedger(db), {
      capUsd: 50,
      now: (): Date => new Date('2026-12-10T12:00:00.000Z'),
    });
    const podLogs = JSON.stringify({
      type: 'meter',
      turn: 1,
      input_tokens: 25_000,
      cached_tokens: 0,
      output_tokens: 900,
    });

    const fetchFn = vi.fn((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      if (method === 'POST' && url.endsWith('/jobs')) {
        return Promise.resolve(jsonResponse({ status: { active: 1 } }, 201));
      }
      if (method === 'GET' && url.includes('/jobs/')) {
        // The Job is still alive: GET never returns 404.
        return Promise.resolve(jsonResponse({ status: { active: 1 } }));
      }
      if (method === 'GET' && url.includes('/pods?labelSelector=')) {
        return Promise.resolve(jsonResponse({ items: [{ metadata: { name: 'pod-alive' } }] }));
      }
      if (method === 'GET' && url.includes('/pods/pod-alive/log')) {
        return Promise.resolve(textResponse(podLogs));
      }
      if (method === 'DELETE' && url.includes('/jobs/')) {
        return Promise.resolve(textResponse('internal error', 500));
      }
      return Promise.resolve(textResponse('not found', 404));
    });

    const runner = new GkeBotyRunner({
      clusterEndpoint: 'https://gke.test.local',
      pollIntervalMs: 5,
      logReadTimeoutMs: 200,
      fetchFn: fetchFn as unknown as typeof fetch,
      getAccessToken: (): Promise<string> => Promise.resolve('fake-token'),
    });
    const runtime = new GkeBotyRuntime({
      runner,
      ticketId: 'delete-fails',
      role: 'builder',
      model: 'Qwen/Qwen4-35B-A3B',
      timeoutMs: 30,
      guard,
    });

    const error = await runtime
      .complete({ messages: [{ role: 'user', content: 'do work' }], callId: 'call-delete-fails' })
      .then(() => undefined, (err: unknown) => err);

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    // The error must NOT claim the Job was cleaned up when it was not.
    expect(message).not.toContain('was cleaned up');
    expect(message).toContain('could NOT be confirmed gone');

    // Partial usage was NOT settled: the full $0.25 reservation stays counted.
    const month = db.docs.get('spend/2026-12');
    expect(month?.['totalUsd']).toBeCloseTo(0.25, 8);
    const call = db.docs.get('spend/2026-12/calls/call-delete-fails');
    expect(call).toMatchObject({ state: 'reserved', usageUnknown: true, reservedUsd: 0.25 });
    expect(call?.['usageUnknownReason']).toBe('k8s_delete_failed');
  });

  it('settles partial usage when DELETE fails but a follow-up GET confirms the Job is gone (404)', async () => {
    const db = new MemorySpendDb();
    const guard = new HfSpendGuard(new DocumentSpendLedger(db), {
      capUsd: 50,
      now: (): Date => new Date('2026-12-10T12:00:00.000Z'),
    });
    const podLogs = JSON.stringify({
      type: 'meter',
      turn: 1,
      input_tokens: 25_000,
      cached_tokens: 0,
      output_tokens: 900,
    });
    let deleteAttempted = false;

    const fetchFn = vi.fn((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      if (method === 'POST' && url.endsWith('/jobs')) {
        return Promise.resolve(jsonResponse({ status: { active: 1 } }, 201));
      }
      if (method === 'GET' && url.includes('/jobs/')) {
        if (deleteAttempted) return Promise.resolve(textResponse('not found', 404));
        return Promise.resolve(jsonResponse({ status: { active: 1 } }));
      }
      if (method === 'GET' && url.includes('/pods?labelSelector=')) {
        return Promise.resolve(jsonResponse({ items: [{ metadata: { name: 'pod-gone' } }] }));
      }
      if (method === 'GET' && url.includes('/pods/pod-gone/log')) {
        return Promise.resolve(textResponse(podLogs));
      }
      if (method === 'DELETE' && url.includes('/jobs/')) {
        deleteAttempted = true;
        return Promise.resolve(textResponse('internal error', 500));
      }
      return Promise.resolve(textResponse('not found', 404));
    });

    const runner = new GkeBotyRunner({
      clusterEndpoint: 'https://gke.test.local',
      pollIntervalMs: 5,
      logReadTimeoutMs: 200,
      fetchFn: fetchFn as unknown as typeof fetch,
      getAccessToken: (): Promise<string> => Promise.resolve('fake-token'),
    });
    const runtime = new GkeBotyRuntime({
      runner,
      ticketId: 'delete-500-gone',
      role: 'builder',
      model: 'Qwen/Qwen4-35B-A3B',
      timeoutMs: 30,
      guard,
    });

    const error = await runtime
      .complete({ messages: [{ role: 'user', content: 'do work' }], callId: 'call-gone' })
      .then(() => undefined, (err: unknown) => err);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('was cleaned up');

    // Confirmed gone: partial usage IS settled, so the hold drops to the real cost.
    const call = db.docs.get('spend/2026-12/calls/call-gone');
    expect(call?.['state']).toBe('reserved');
    expect(call?.['usageUnknown']).toBeUndefined();
    expect(call?.['costUsd']).toBeGreaterThan(0);
    expect(call?.['costUsd']).toBeLessThan(0.25);
    expect(db.docs.get('spend/2026-12')?.['totalUsd']).toBeCloseTo(
      call?.['costUsd'] as number,
      8,
    );
  });

  it('reports the real DAG node budget (ms) in the abort error, not the runner default', async () => {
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
        return Promise.resolve(jsonResponse({ status: 'Success' }));
      }
      return Promise.resolve(textResponse('not found', 404));
    });

    const runner = new GkeBotyRunner({
      clusterEndpoint: 'https://gke.test.local',
      pollIntervalMs: 5,
      // The runner's own default is 30 minutes; the node budget is 40ms.
      defaultTimeoutMs: 1_800_000,
      fetchFn: fetchFn as unknown as typeof fetch,
      getAccessToken: (): Promise<string> => Promise.resolve('fake-token'),
    });
    const runtime = new GkeBotyRuntime({
      runner,
      ticketId: 'budget-ms',
      role: 'builder',
      model: 'Qwen/Qwen4-35B-A3B',
    });

    const testDir = join(tmpdir(), `gke-budget-${randomBytes(4).toString('hex')}`);
    await fs.mkdir(testDir, { recursive: true });
    try {
      const result = await new DagExecutor({
        repoPath: testDir,
        boardPath: join(testDir, 'board.jsonl'),
        roleRuntimes: new Map([['builder', runtime]]),
      }).execute({
        nodes: [
          {
            id: 'builder',
            role: 'builder',
            task: 'Hang forever',
            fileScope: ['a.ts'],
            inputs: [],
            budget: { maxAttempts: 1, timeoutMs: 40 },
          },
        ],
        edges: [],
        maxParallelism: 1,
        totalBudgetCap: 1,
      });

      const error = result.nodeExecutions.get('builder')?.error ?? '';
      expect(error).toContain('aborted after 40ms');
      expect(error).not.toContain('1800000ms');
    } finally {
      await fs.rm(testDir, { recursive: true, force: true });
    }
  });

  it('parses a failed OTLP export (HTTP 403) into GkeBotyJobResult.warnings', async () => {
    const logs = [
      JSON.stringify({ type: 'token_delta', turn: 1, delta: 'Done.' }),
      JSON.stringify({
        type: 'meter',
        turn: 1,
        context_tokens: 100,
        input_tokens: 100,
        cached_tokens: 0,
        output_tokens: 10,
        cost_usd: 0.0001,
        elapsed_s: 1.0,
        line: 'turn 1',
      }),
      JSON.stringify({
        type: 'done',
        stop_reason: 'completed',
        turns: 1,
        total_cost_usd: 0.0001,
        result_path: '/sessions/run/result.md',
        warnings: ['OTLP trace export failed with HTTP 403'],
      }),
    ].join('\n');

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
      if (method === 'GET' && url.includes('/pods/boty-pod-1/log')) {
        return Promise.resolve(textResponse(logs));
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
      ticketId: 'otlp-403',
      role: 'builder',
      task: 'Do work',
      maxCostUsd: 0.25,
      timeoutMs: 5_000,
    });

    expect(result.status).toBe('succeeded');
    expect(result.warnings).toEqual(['OTLP trace export failed with HTTP 403']);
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
      runner.runJob({ ticketId: 'err-1', role: 'builder', task: 'Do work', maxCostUsd: 0.25 }),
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

  it('createTicketRoleRuntimes creates GkeBotyRuntime instances with providerSuffix and repo/branch in gke mode', async () => {
    const submittedManifests: Array<{
      spec: { template: { spec: { containers: Array<{ env: Array<{ name: string; value?: string }> }> } } };
    }> = [];

    const fetchFn = vi.fn((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      if (method === 'POST' && url.endsWith('/jobs')) {
        submittedManifests.push(
          JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as (typeof submittedManifests)[number],
        );
        return Promise.resolve(jsonResponse({ status: { active: 1 } }, 201));
      }
      if (method === 'GET' && url.includes('/jobs/')) {
        return Promise.resolve(jsonResponse({ status: { succeeded: 1 } }));
      }
      if (method === 'GET' && url.includes('/pods?labelSelector=')) {
        return Promise.resolve(jsonResponse({ items: [] }));
      }
      return Promise.resolve(textResponse('not found', 404));
    });

    const runner = new GkeBotyRunner({
      clusterEndpoint: 'https://gke.test.local',
      pollIntervalMs: 5,
      fetchFn: fetchFn as unknown as typeof fetch,
      getAccessToken: (): Promise<string> => Promise.resolve('fake-token'),
    });
    const runtimes = createTicketRoleRuntimes('ticket-gke', {
      executionMode: 'gke',
      gkeRunner: runner,
      repo: 'iker592/factory',
      branch: 'boty/ticket-ticket-gke',
    });

    expect(runtimes.get('builder')).toBeInstanceOf(GkeBotyRuntime);
    expect(runtimes.get('verifier')).toBeInstanceOf(GkeBotyRuntime);
    expect(runtimes.get('reviewer')).toBeInstanceOf(GkeBotyRuntime);
    expect(runtimes.get('builder')?.getName()).toBe('gke-boty');
    // getModel() stays un-suffixed so HfSpendGuard priceModelCall() matches HF_PRICES.models
    expect(runtimes.get('builder')?.getModel()).toBe('deepseek-ai/DeepSeek-V4.1-Flash-1214');
    expect(runtimes.get('reviewer')?.getModel()).toBe('deepseek-ai/DeepSeek-V4.1-Flash-1214');

    await runtimes.get('builder')?.complete({ messages: [{ role: 'user', content: 'build' }] });
    await runtimes.get('reviewer')?.complete({ messages: [{ role: 'user', content: 'review' }] });

    const builderEnv = submittedManifests[0]?.spec.template.spec.containers[0]?.env ?? [];
    const builderCfg = JSON.parse(builderEnv.find(e => e.name === 'BOTY_CONFIG')?.value ?? '{}') as {
      model?: string;
    };
    expect(builderCfg.model).toBe('deepseek-ai/DeepSeek-V4.1-Flash-1214:together');
    expect(builderEnv.find(e => e.name === 'BOTY_REPO')?.value).toBe('iker592/factory');
    expect(builderEnv.find(e => e.name === 'BOTY_BRANCH')?.value).toBe('boty/ticket-ticket-gke');

    const reviewerEnv = submittedManifests[1]?.spec.template.spec.containers[0]?.env ?? [];
    const reviewerCfg = JSON.parse(reviewerEnv.find(e => e.name === 'BOTY_CONFIG')?.value ?? '{}') as {
      model?: string;
    };
    expect(reviewerCfg.model).toBe('deepseek-ai/DeepSeek-V4.1-Flash-1214:together');
  });

  it('runs a full ticket DAG via productionDeps when BOTY_EXECUTION_MODE=gke', async () => {
    const testDir = join(tmpdir(), `gke-run-ticket-${randomBytes(4).toString('hex')}`);
    await fs.mkdir(testDir, { recursive: true });

    const originalEnv = process.env;
    process.env = {
      ...originalEnv,
      BOTY_EXECUTION_MODE: 'gke',
      GKE_CLUSTER_ENDPOINT: 'https://gke.test.local',
      // The fail-closed GitHub CI gate requires a token; the mocked fetchFn
      // below serves the PR + check-runs responses so no live API is called.
      GITHUB_TOKEN: 'ghp_fake_token',
      BOARD_PATH: join(testDir, 'board.jsonl'),
      REPO_PATH: testDir,
      // No Notion in tests: productionDeps must not hit the real API.
      NOTION_TOKEN: '',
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
      // GitHub CI gate mocks: branch exists, no open PR yet, PR created on
      // HEAD_SHA, fresh head SHA resolves to HEAD_SHA, all six checks green.
      if (method === 'GET' && url.includes('/compare/main...boty/ticket-ticket-gke-e2e')) {
        return Promise.resolve(jsonResponse({ ahead_by: 1 }));
      }
      if (method === 'GET' && url.includes('/pulls?state=open')) {
        return Promise.resolve(jsonResponse([]));
      }
      if (method === 'POST' && url === 'https://api.github.com/repos/iker592/factory/pulls') {
        return Promise.resolve(
          jsonResponse(
            {
              html_url: 'https://github.com/iker592/factory/pull/78',
              number: 78,
              head: { sha: 'abc123def456' },
            },
            201,
          ),
        );
      }
      if (method === 'GET' && url.includes('/pulls/78')) {
        return Promise.resolve(jsonResponse({ head: { sha: 'abc123def456' } }));
      }
      if (method === 'GET' && url.includes('/commits/abc123def456/check-runs')) {
        const checkRuns = REQUIRED_CI_CHECKS.map((name, index) => ({
          id: 1000 + index,
          name,
          status: 'completed',
          conclusion: 'success',
          app: { slug: 'github-actions' },
          check_suite: { id: 100 },
          started_at: '2026-12-22T00:00:00Z',
          completed_at: '2026-12-22T00:05:00Z',
        }));
        return Promise.resolve(jsonResponse({ check_runs: checkRuns }));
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

      // Route the fail-closed GitHub CI gate through the mocked fetchFn too.
      const result = await runTicket('ticket-gke-e2e', deps, { fetchFn: fetchFn as unknown as typeof fetch });
      // The PR is opened after the build, so a successful result carries its URL.
      expect(result).toEqual({
        started: true,
        ticketId: 'ticket-gke-e2e',
        success: true,
        prUrl: 'https://github.com/iker592/factory/pull/78',
      });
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

describe('Notion ticket DAG & GitHub PR creation helpers', () => {
  it('normalizes ticket repo names and builds deterministic branch names', () => {
    expect(resolveTicketRepo(undefined)).toBe('iker592/factory');
    expect(resolveTicketRepo('')).toBe('iker592/factory');
    expect(resolveTicketRepo('not-a-valid-repo')).toBe('iker592/factory');
    expect(resolveTicketRepo('iker592/factory')).toBe('iker592/factory');
    expect(resolveTicketRepo('https://github.com/iker592/factory.git')).toBe('iker592/factory');
    expect(ticketBranchName('34a875ba-9997-810e-a7fa-e5e7ef63022a')).toBe(
      'boty/ticket-34a875ba-9997-810e-a7fa-e5e7ef63',
    );
  });

  it('builds a valid DAG from a real Notion ticket', () => {
    const dag = buildTicketDagFromTicket({
      id: '34a875ba-9997-810e-a7fa-e5e7ef63022a',
      title: 'Add healthcheck endpoint',
      description: 'Return 200 OK JSON on /healthz with unit test.',
      repo: 'iker592/factory',
    });

    const validation = new DagValidator().validate(dag);
    expect(validation.valid).toBe(true);
    expect(dag.nodes.map(n => n.id)).toEqual(['builder', 'verifier', 'reviewer']);
    expect(dag.nodes[0]?.task).toContain('Add healthcheck endpoint');
    expect(dag.nodes[0]?.task).toContain('Return 200 OK JSON on /healthz with unit test.');
    expect(dag.nodes[1]?.task).toContain('Verify Ticket');
    expect(dag.nodes[2]?.task).toContain('Lightweight review');
  });

  it('skips PR creation when branch does not exist or has no commits ahead', async () => {
    const notFoundFetch = vi.fn((): Promise<Response> =>
      Promise.resolve(textResponse('Not Found', 404)),
    );
    const missing = await ensureGitHubPullRequest({
      repo: 'iker592/factory',
      branch: 'boty/ticket-missing',
      title: 'Missing branch',
      body: 'body',
      token: 'ghp_test',
      fetchFn: notFoundFetch,
    });
    expect(missing).toEqual({
      created: false,
      reused: false,
      skippedReason: 'branch_not_found',
    });

    const zeroAheadFetch = vi.fn((): Promise<Response> =>
      Promise.resolve(jsonResponse({ ahead_by: 0 })),
    );
    const noCommits = await ensureGitHubPullRequest({
      repo: 'iker592/factory',
      branch: 'boty/ticket-empty',
      title: 'No commits',
      body: 'body',
      token: 'ghp_test',
      fetchFn: zeroAheadFetch,
    });
    expect(noCommits).toEqual({
      created: false,
      reused: false,
      skippedReason: 'no_commits_ahead',
    });
  });

  it('reuses an existing open PR for the head branch', async () => {
    const fetchFn = vi.fn((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.includes('/compare/')) {
        return Promise.resolve(jsonResponse({ ahead_by: 2 }));
      }
      if (method === 'GET' && url.includes('/pulls?state=open')) {
        return Promise.resolve(
          jsonResponse([{ html_url: 'https://github.com/iker592/factory/pull/42', number: 42 }]),
        );
      }
      return Promise.resolve(textResponse('unexpected POST', 500));
    });

    const res = await ensureGitHubPullRequest({
      repo: 'iker592/factory',
      branch: 'boty/ticket-abc',
      title: 'Existing PR',
      body: 'Summary',
      token: 'ghp_test',
      fetchFn,
    });

    expect(res).toEqual({
      created: false,
      reused: true,
      prUrl: 'https://github.com/iker592/factory/pull/42',
      prNumber: 42,
    });
  });

  it('creates a new GitHub PR when commits are ahead and no open PR exists', async () => {
    let postBody: Record<string, unknown> | undefined;
    const fetchFn = vi.fn((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.includes('/compare/')) {
        return Promise.resolve(jsonResponse({ ahead_by: 1 }));
      }
      if (method === 'GET' && url.includes('/pulls?state=open')) {
        return Promise.resolve(jsonResponse([]));
      }
      if (method === 'POST' && url === 'https://api.github.com/repos/iker592/factory/pulls') {
        postBody = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>;
        return Promise.resolve(
          jsonResponse({ html_url: 'https://github.com/iker592/factory/pull/99', number: 99 }, 201),
        );
      }
      return Promise.resolve(textResponse('not found', 404));
    });

    const res = await ensureGitHubPullRequest({
      repo: 'iker592/factory',
      branch: 'boty/ticket-xyz',
      title: 'Fix wiring',
      body: 'PR body',
      token: 'ghp_test',
      fetchFn,
    });

    expect(res).toEqual({
      created: true,
      reused: false,
      prUrl: 'https://github.com/iker592/factory/pull/99',
      prNumber: 99,
    });
    expect(postBody).toEqual({
      title: 'Fix wiring',
      head: 'boty/ticket-xyz',
      base: 'main',
      body: 'PR body',
    });
  });
});
