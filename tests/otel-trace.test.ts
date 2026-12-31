import { describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomBytes } from 'crypto';
import {
  DEFAULT_TELEMETRY_ENDPOINT,
  buildVerifyCheckOtlpPayload,
  exportVerifyCheckSpans,
  isValidTraceId,
  redactSecrets,
} from '../packages/sdk/src/otel-trace.js';
import { buildBotyJobManifest, resolveGkeBotyConfig } from '../packages/sdk/src/gke-boty-runner.js';
import { generateTraceId, runTicketDag } from '../packages/sdk/src/ticket-runner.js';
import { HfSpendGuard } from '../packages/sdk/src/hf-spend.js';
import { DocumentSpendLedger, MemorySpendDb } from '../packages/sdk/src/spend-ledger.js';
import type { RunStore, RunSummaryDoc } from '../packages/sdk/src/storage-gcp.js';
import type {
  CompletionRequest,
  CompletionResponse,
  Runtime,
  StreamEvent,
} from '../packages/sdk/src/runtime.js';

const QWEN = 'Qwen/Qwen4-35B-A3B';
const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';

class MemoryRuns implements RunStore {
  readonly runs = new Map<string, RunSummaryDoc>();
  readonly writes: Array<Partial<RunSummaryDoc>> = [];
  upsertRun(runId: string, data: Partial<RunSummaryDoc>): Promise<void> {
    this.writes.push({ ...data });
    this.runs.set(runId, { ...this.runs.get(runId), ...data } as RunSummaryDoc);
    return Promise.resolve();
  }
}

class OkRuntime implements Runtime {
  getName(): string {
    return 'fake';
  }
  getModel(): string {
    return QWEN;
  }
  complete(_request: CompletionRequest): Promise<CompletionResponse> {
    return Promise.resolve({
      content: 'ok',
      usage: { promptTokens: 10, completionTokens: 5, cachedTokens: 0, totalTokens: 15 },
    });
  }
  streamComplete(
    request: CompletionRequest,
    _onEvent: (event: StreamEvent) => void,
  ): Promise<CompletionResponse> {
    return this.complete(request);
  }
}

function singleNodeDag(): Parameters<typeof runTicketDag>[1]['dag'] {
  return {
    nodes: [{
      id: 'builder',
      role: 'builder',
      task: 'ok',
      fileScope: ['a.ts'],
      inputs: [],
      budget: { maxAttempts: 1, timeoutMs: 5000 },
    }],
    edges: [],
    maxParallelism: 1,
    totalBudgetCap: 1,
  };
}

describe('traceId generation & persistence', () => {
  it('generates a 32-char lowercase hex trace id', () => {
    const id = generateTraceId();
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(isValidTraceId(id)).toBe(true);
    expect(generateTraceId()).not.toBe(id);
    expect(isValidTraceId('not-a-trace')).toBe(false);
    expect(isValidTraceId('4BF92F3577B34DA6A3CE929D0E0E4736')).toBe(false);
  });

  it('persists traceId on runs/{runId} and accepts an injected traceId', async () => {
    const testDir = join(tmpdir(), `otel-trace-${randomBytes(4).toString('hex')}`);
    await fs.mkdir(testDir, { recursive: true });
    const runs = new MemoryRuns();
    try {
      const result = await runTicketDag('ticket-trace', {
        guard: new HfSpendGuard(new DocumentSpendLedger(new MemorySpendDb()), { capUsd: 50 }),
        nextCall: { model: QWEN, inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 },
        dag: singleNodeDag(),
        roleRuntimes: new Map([['builder', new OkRuntime()]]),
        repoPath: testDir,
        boardPath: join(testDir, 'board.jsonl'),
        runStore: runs,
        traceId: TRACE_ID,
      });
      expect(result).toEqual({ started: true, ticketId: 'ticket-trace', success: true });
      expect(runs.writes[0]).toMatchObject({ status: 'running', traceId: TRACE_ID });
      expect(runs.runs.get('ticket-trace')?.traceId).toBe(TRACE_ID);
    } finally {
      await fs.rm(testDir, { recursive: true, force: true });
    }
  });

  it('generates a traceId when none is injected', async () => {
    const testDir = join(tmpdir(), `otel-trace-gen-${randomBytes(4).toString('hex')}`);
    await fs.mkdir(testDir, { recursive: true });
    const runs = new MemoryRuns();
    try {
      await runTicketDag('ticket-gen', {
        guard: new HfSpendGuard(new DocumentSpendLedger(new MemorySpendDb()), { capUsd: 50 }),
        nextCall: { model: QWEN, inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 },
        dag: singleNodeDag(),
        roleRuntimes: new Map([['builder', new OkRuntime()]]),
        repoPath: testDir,
        boardPath: join(testDir, 'board.jsonl'),
        runStore: runs,
      });
      const traceId = runs.runs.get('ticket-gen')?.traceId;
      expect(traceId).toMatch(/^[0-9a-f]{32}$/);
    } finally {
      await fs.rm(testDir, { recursive: true, force: true });
    }
  });
});

describe('GKE pod trace env vars', () => {
  it('passes BOTY_TRACE_ID, BOTY_TICKET_ID, BOTY_RUN_ID, BOTY_TRACE_ENABLED and the OTLP endpoint', () => {
    const cfg = resolveGkeBotyConfig({ projectId: 'iker-factory', hfSecretName: 'boty-secrets' });
    const manifest = buildBotyJobManifest(
      'boty-t9-builder-abcdef',
      {
        ticketId: 'T-9',
        role: 'builder',
        task: 'Do work',
        traceId: TRACE_ID,
        runId: 'run-9',
      },
      cfg,
    );
    const env = manifest.spec.template.spec.containers[0]?.env ?? [];
    const value = (name: string): string | undefined => env.find(e => e.name === name)?.value;
    expect(value('BOTY_TRACE_ID')).toBe(TRACE_ID);
    expect(value('BOTY_TICKET_ID')).toBe('T-9');
    expect(value('BOTY_RUN_ID')).toBe('run-9');
    expect(value('BOTY_TRACE_ENABLED')).toBe('true');
    expect(value('GCP_PROJECT_ID')).toBe('iker-factory');
    expect(value('OTEL_EXPORTER_OTLP_TRACES_ENDPOINT')).toBe(DEFAULT_TELEMETRY_ENDPOINT);
    // No key files: auth is Workload Identity only.
    expect(env.some(e => /GOOGLE_APPLICATION_CREDENTIALS|key\.json/i.test(e.name))).toBe(false);
  });

  it('defaults BOTY_RUN_ID to the ticket id and omits trace env when no traceId is given', () => {
    const cfg = resolveGkeBotyConfig({ projectId: 'iker-factory', hfSecretName: 'boty-secrets' });
    const withTrace = buildBotyJobManifest(
      'boty-t10-builder-abcdef',
      { ticketId: 'T-10', role: 'builder', task: 'Do work', traceId: TRACE_ID },
      cfg,
    );
    const env = withTrace.spec.template.spec.containers[0]?.env ?? [];
    expect(env.find(e => e.name === 'BOTY_RUN_ID')?.value).toBe('T-10');

    const withoutTrace = buildBotyJobManifest(
      'boty-t11-builder-abcdef',
      { ticketId: 'T-11', role: 'builder', task: 'Do work' },
      cfg,
    );
    const env2 = withoutTrace.spec.template.spec.containers[0]?.env ?? [];
    expect(env2.find(e => e.name === 'BOTY_TRACE_ID')).toBeUndefined();
    expect(env2.find(e => e.name === 'BOTY_TRACE_ENABLED')).toBeUndefined();
  });
});

describe('exportVerifyCheckSpans', () => {
  it('redacts ghp_, hf_, sk- and Bearer secrets', () => {
    const redacted = redactSecrets(
      'ghp_abcdef123456 hf_abcdef123456 sk-abcdef123456 Bearer abc.def.ghi token=supersecret',
    );
    expect(redacted).not.toContain('ghp_abcdef123456');
    expect(redacted).not.toContain('hf_abcdef123456');
    expect(redacted).not.toContain('sk-abcdef123456');
    expect(redacted).not.toContain('abc.def.ghi');
    expect(redacted).not.toContain('supersecret');
    expect(redacted).toContain('[REDACTED]');
  });

  it('emits one span per check with check.name and check.conclusion', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchFn = vi.fn((_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      bodies.push(JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>);
      return Promise.resolve(new Response('{}', { status: 200 }));
    });

    const ok = await exportVerifyCheckSpans({
      traceId: TRACE_ID,
      ticketId: 'T-1',
      runId: 'T-1',
      projectId: 'iker-factory',
      endpoint: 'https://telemetry.googleapis.com/v1/traces',
      tokenProvider: () => Promise.resolve('fake-token'),
      fetchFn,
      checks: [
        { name: 'npm run typecheck', conclusion: 'passed', detail: 'ghp_secret123456' },
        { name: 'test-rust', conclusion: 'failed', detail: 'Bearer abc.def' },
      ],
    });
    expect(ok).toBe(true);
    expect(bodies).toHaveLength(1);

    const payload = bodies[0] as {
      resourceSpans: Array<{
        resource: { attributes: Array<{ key: string; value: { stringValue: string } }> };
        scopeSpans: Array<{
          spans: Array<{
            traceId: string;
            name: string;
            attributes: Array<{ key: string; value: { stringValue: string } }>;
          }>;
        }>;
      }>;
    };
    const resource = payload.resourceSpans[0]?.resource.attributes ?? [];
    expect(resource.find(a => a.key === 'service.name')?.value.stringValue).toBe('boty-kernel');
    const spans = payload.resourceSpans[0]?.scopeSpans[0]?.spans ?? [];
    expect(spans).toHaveLength(2);
    expect(spans.every(span => span.traceId === TRACE_ID)).toBe(true);
    expect(spans.every(span => span.name === 'boty.verify_check')).toBe(true);
    const attrs = (index: number): Record<string, string> =>
      Object.fromEntries(
        (spans[index]?.attributes ?? []).map(a => [a.key, a.value.stringValue]),
      );
    expect(attrs(0)['check.name']).toBe('npm run typecheck');
    expect(attrs(0)['check.conclusion']).toBe('passed');
    expect(attrs(1)['check.name']).toBe('test-rust');
    expect(attrs(1)['check.conclusion']).toBe('failed');
    // Secrets in check detail are redacted before export.
    expect(JSON.stringify(payload)).not.toContain('ghp_secret123456');
    expect(JSON.stringify(payload)).not.toContain('abc.def');
  });

  it('never throws or hangs when the endpoint is missing or unreachable', async () => {
    const originalEnv = process.env;
    process.env = { ...originalEnv };
    delete process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    delete process.env.BOTY_TRACE_ENABLED;
    try {
      // No endpoint configured => no-op, no throw.
      await expect(
        exportVerifyCheckSpans({ traceId: TRACE_ID, checks: [{ name: 'x', conclusion: 'passed' }] }),
      ).resolves.toBe(false);

      // Unreachable endpoint => resolves false, never throws.
      const failingFetch = vi.fn(() => Promise.reject(new Error('ECONNREFUSED')));
      await expect(
        exportVerifyCheckSpans({
          traceId: TRACE_ID,
          endpoint: 'https://telemetry.googleapis.com/v1/traces',
          tokenProvider: () => Promise.resolve(null),
          fetchFn: failingFetch,
          checks: [{ name: 'x', conclusion: 'passed' }],
        }),
      ).resolves.toBe(false);

      // Invalid trace id => no-op.
      await expect(
        exportVerifyCheckSpans({
          traceId: 'bogus',
          endpoint: 'https://telemetry.googleapis.com/v1/traces',
          checks: [{ name: 'x', conclusion: 'passed' }],
        }),
      ).resolves.toBe(false);

      // A hanging fetch is bounded by the timeout.
      const hangingFetch = vi.fn(
        (_url: string | URL | Request, init?: RequestInit): Promise<Response> =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
          }),
      );
      const started = Date.now();
      await expect(
        exportVerifyCheckSpans({
          traceId: TRACE_ID,
          endpoint: 'https://telemetry.googleapis.com/v1/traces',
          tokenProvider: () => Promise.resolve(null),
          fetchFn: hangingFetch,
          timeoutMs: 50,
          checks: [{ name: 'x', conclusion: 'passed' }],
        }),
      ).resolves.toBe(false);
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      process.env = originalEnv;
    }
  });

  it('builds a payload with one span per check and the shared trace id', () => {
    const payload = buildVerifyCheckOtlpPayload({
      traceId: TRACE_ID,
      projectId: 'iker-factory',
      checks: [
        { name: 'a', conclusion: 'passed' },
        { name: 'b', conclusion: 'failed' },
      ],
    });
    const spans = (payload as {
      resourceSpans: Array<{ scopeSpans: Array<{ spans: unknown[] }> }>;
    }).resourceSpans[0]?.scopeSpans[0]?.spans;
    expect(spans).toHaveLength(2);
  });
});
