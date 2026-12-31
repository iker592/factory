import { describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomBytes } from 'crypto';
import {
  DEFAULT_TELEMETRY_ENDPOINT,
  DEFAULT_TIMEOUT_MS,
  METADATA_TOKEN_URL,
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
        maxCostUsd: 0.25,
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
      { ticketId: 'T-10', role: 'builder', task: 'Do work', maxCostUsd: 0.25, traceId: TRACE_ID },
      cfg,
    );
    const env = withTrace.spec.template.spec.containers[0]?.env ?? [];
    expect(env.find(e => e.name === 'BOTY_RUN_ID')?.value).toBe('T-10');

    const withoutTrace = buildBotyJobManifest(
      'boty-t11-builder-abcdef',
      { ticketId: 'T-11', role: 'builder', task: 'Do work', maxCostUsd: 0.25 },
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

  it('redacts escaped JSON secret fields and underscore-prefixed tokens', () => {
    // Edge case 1: double-serialized JSON, quotes escaped with backslashes.
    const escapedJson = 'escaped JSON: "{\\"password\\": \\"escapedPasswordValue123\\"}"';
    const escapedOut = redactSecrets(escapedJson);
    expect(escapedOut).not.toContain('escapedPasswordValue123');
    expect(escapedOut).toContain('[REDACTED]');

    // Edge case 2: a known token prefix attached after an underscore.
    const prefixedOut = redactSecrets('prefix_hf_attachedTokenValue123456789');
    expect(prefixedOut).not.toContain('attachedTokenValue123456789');
    expect(prefixedOut).toContain('[REDACTED]');

    // Every known prefix must survive a preceding identifier character.
    for (const token of [
      'prefix_github_pat_attachedPatValue123456',
      'prefix_ghp_attachedGhpValue123456',
      'prefix_gho_attachedGhoValue123456',
      'prefix_hf_attachedHfValue123456',
      'prefix_secret_attachedSecretValue123456',
      'prefix_ntn_attachedNtnValue123456',
      'prefix_sk-attachedSkValue123456',
    ]) {
      const out = redactSecrets(token);
      expect(out).not.toContain('attached');
      expect(out).toContain('[REDACTED]');
    }

    // Short payloads after a prefix must not be redacted (normal English words).
    for (const word of ['disk-space', 'risk-free', 'secret_sauce', 'hf_ok', 'ghp_abc']) {
      expect(redactSecrets(word)).toBe(word);
    }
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

// ---------------------------------------------------------------------------
// Structural redaction: exact env-var values + every exported string
// ---------------------------------------------------------------------------

const ENV_SECRETS: Array<[string, string]> = [
  ['HF_TOKEN', 'hf_EnvHfTokenValue123456'],
  ['NOTION_TOKEN', 'ntn_EnvNotionTokenValue987654'],
  ['FACTORY_GITHUB_TOKEN', 'ghp_EnvFactoryGithubToken555'],
  ['BOTY_EXTRA_SECRET', 'EnvExtraSecretValue777'],
];

const PATTERN_SECRETS = [
  'ghp_PatternToken111',
  'hf_PatternHf222',
  'sk-PatternKey333',
  'secret_PatternNotion444',
  'ntn_PatternNotion555',
  'PatternJwt666',
];

describe('structural redaction of exported spans', () => {
  it('redacts env-var values and every pattern in ticketId, runId and check fields', async () => {
    const originalEnv = process.env;
    process.env = { ...originalEnv };
    for (const [name, value] of ENV_SECRETS) process.env[name] = value;
    try {
      const [hf, notion, gh, extra] = ENV_SECRETS.map(([, v]) => v);
      const bodies: string[] = [];
      const fetchFn = vi.fn(
        (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
          bodies.push(typeof init?.body === 'string' ? init.body : '');
          return Promise.resolve(new Response('{}', { status: 200 }));
        },
      );

      const ok = await exportVerifyCheckSpans({
        traceId: TRACE_ID,
        ticketId: `ticket-${gh}-${hf}`,
        runId: `run-${notion}-${extra}`,
        projectId: 'iker-factory',
        endpoint: 'https://telemetry.googleapis.com/v1/traces',
        tokenProvider: () => Promise.resolve('fake-token'),
        fetchFn,
        checks: [
          {
            name: `check-${hf}-${PATTERN_SECRETS[0]}`,
            conclusion: `conclusion-${notion}-${PATTERN_SECRETS[1]}`,
            detail: `${extra} ${gh} ${PATTERN_SECRETS[2]} ${PATTERN_SECRETS[3]} ${PATTERN_SECRETS[4]} Bearer ${PATTERN_SECRETS[5]}`,
          },
        ],
      });
      expect(ok).toBe(true);
      expect(bodies).toHaveLength(1);
      const body = bodies[0] ?? '';

      const forbidden = [...ENV_SECRETS.map(([, v]) => v), ...PATTERN_SECRETS];
      for (const secret of forbidden) {
        expect(body).not.toContain(secret);
      }
      expect(body).toContain('[REDACTED]');
    } finally {
      process.env = originalEnv;
    }
  });

  it('redacts secrets in the payload built by buildVerifyCheckOtlpPayload', () => {
    const originalEnv = process.env;
    process.env = { ...originalEnv };
    process.env['HF_TOKEN'] = 'hf_EnvHfTokenValue123456';
    try {
      const payload = buildVerifyCheckOtlpPayload({
        traceId: TRACE_ID,
        ticketId: 'ticket-hf_EnvHfTokenValue123456',
        runId: 'run-ntn_EnvNotionTokenValue987654',
        projectId: 'iker-factory',
        checks: [
          {
            name: 'check-ghp_PatternToken111',
            conclusion: 'passed',
            detail: 'secret_PatternNotion444 ntn_PatternNotion555 Bearer PatternJwt666',
          },
        ],
      });
      const json = JSON.stringify(payload);
      for (const secret of [
        'hf_EnvHfTokenValue123456',
        'ntn_EnvNotionTokenValue987654',
        'ghp_PatternToken111',
        'secret_PatternNotion444',
        'ntn_PatternNotion555',
        'PatternJwt666',
      ]) {
        expect(json).not.toContain(secret);
      }
    } finally {
      process.env = originalEnv;
    }
  });
});

// ---------------------------------------------------------------------------
// Production-shaped export: verify + CI spans, one POST, shared deadline
// ---------------------------------------------------------------------------

interface CapturedPost {
  url: string;
  headers: Record<string, string>;
  body: string;
}

function stubFetch(captured: CapturedPost[]): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = vi.fn(
    (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === METADATA_TOKEN_URL) {
        return Promise.resolve(
          new Response(JSON.stringify({ access_token: 'fake-wi-token' }), { status: 200 }),
        );
      }
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) {
        headers[k.toLowerCase()] = v;
      }
      captured.push({
        url,
        headers,
        body: typeof init?.body === 'string' ? init.body : '',
      });
      return Promise.resolve(new Response('{}', { status: 200 }));
    },
  );
  return () => {
    globalThis.fetch = original;
  };
}

describe('production-shaped trace export', () => {
  it('POSTs verify and CI check spans to the Telemetry API with WI auth and project header', async () => {
    const originalEnv = process.env;
    process.env = { ...originalEnv };
    delete process.env['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT'];
    delete process.env['OTEL_EXPORTER_OTLP_ENDPOINT'];
    process.env['GCP_PROJECT_ID'] = 'iker-factory';
    process.env['BOTY_TRACE_ENABLED'] = 'true';

    const testDir = join(tmpdir(), `otel-prod-${randomBytes(4).toString('hex')}`);
    await fs.mkdir(testDir, { recursive: true });
    const captured: CapturedPost[] = [];
    const restore = stubFetch(captured);
    try {
      const result = await runTicketDag('ticket-prod', {
        guard: new HfSpendGuard(new DocumentSpendLedger(new MemorySpendDb()), { capUsd: 50 }),
        nextCall: { model: QWEN, inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 },
        dag: singleNodeDag(),
        roleRuntimes: new Map([['builder', new OkRuntime()]]),
        repoPath: testDir,
        boardPath: join(testDir, 'board.jsonl'),
        runStore: new MemoryRuns(),
        traceId: TRACE_ID,
        verifyLocal: () =>
          Promise.resolve({
            passed: true,
            results: [{ command: 'npm run typecheck', exitCode: 0, stdout: 'ok', stderr: '' }],
            failures: [],
          }),
        verifyCi: () =>
          Promise.resolve({
            passed: true,
            headSha: 'abc123',
            codeReview: { status: 'completed', conclusion: 'success', reviewPosted: true, findings: [] },
          }),
      });
      expect(result).toEqual({ started: true, ticketId: 'ticket-prod', success: true });

      // ONE export attempt at the end of the run, carrying verify + CI spans.
      expect(captured).toHaveLength(1);
      const post = captured[0] as CapturedPost;
      expect(post.url).toBe(DEFAULT_TELEMETRY_ENDPOINT);
      expect(post.headers['authorization']).toBe('Bearer fake-wi-token');
      expect(post.headers['x-goog-user-project']).toBe('iker-factory');

      const payload = JSON.parse(post.body) as {
        resourceSpans: Array<{
          scopeSpans: Array<{ spans: Array<{ name: string; attributes: Array<{ key: string; value: { stringValue: string } }> }> }>;
        }>;
      };
      const spans = payload.resourceSpans[0]?.scopeSpans[0]?.spans ?? [];
      const names = spans.map(s => s.attributes.find(a => a.key === 'check.name')?.value.stringValue);
      expect(names).toContain('npm run typecheck');
      expect(spans.length).toBeGreaterThan(1);
      expect(spans.every(s => s.name === 'boty.verify_check')).toBe(true);
    } finally {
      restore();
      process.env = originalEnv;
      await fs.rm(testDir, { recursive: true, force: true });
    }
  });

  it('defaults the export timeout to 2000 ms', () => {
    expect(DEFAULT_TIMEOUT_MS).toBe(2000);
  });

  it('bounds a hanging collector AND a hanging metadata server by ONE shared deadline', async () => {
    const hangingFetch = vi.fn(
      (_url: string | URL | Request, init?: RequestInit): Promise<Response> =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );

    // Hanging collector only.
    let started = Date.now();
    await expect(
      exportVerifyCheckSpans({
        traceId: TRACE_ID,
        endpoint: 'https://telemetry.googleapis.com/v1/traces',
        tokenProvider: () => Promise.resolve('fake-token'),
        fetchFn: hangingFetch,
        timeoutMs: 150,
        checks: [{ name: 'x', conclusion: 'passed' }],
      }),
    ).resolves.toBe(false);
    expect(Date.now() - started).toBeLessThan(500);

    // Hanging metadata server AND hanging collector: still ONE 150 ms budget.
    const originalFetch = globalThis.fetch;
    globalThis.fetch = hangingFetch;
    try {
      started = Date.now();
      await expect(
        exportVerifyCheckSpans({
          traceId: TRACE_ID,
          endpoint: 'https://telemetry.googleapis.com/v1/traces',
          fetchFn: hangingFetch,
          timeoutMs: 150,
          checks: [{ name: 'x', conclusion: 'passed' }],
        }),
      ).resolves.toBe(false);
      expect(Date.now() - started).toBeLessThan(500);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('tracing on by default in GCP', () => {
  const TRACE_ENV_KEYS = [
    'BOTY_TRACE_ENABLED',
    'GCP_PROJECT_ID',
    'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
    'OTEL_EXPORTER_OTLP_ENDPOINT',
  ];

  /** Run `fn` with a clean trace env, then restore the original env exactly. */
  async function withTraceEnv(
    set: Record<string, string>,
    fn: () => Promise<void>,
  ): Promise<void> {
    const originalEnv = process.env;
    process.env = { ...originalEnv };
    for (const key of TRACE_ENV_KEYS) delete process.env[key];
    for (const [key, value] of Object.entries(set)) process.env[key] = value;
    try {
      await fn();
    } finally {
      process.env = originalEnv;
    }
  }

  it('exports to the default endpoint with GCP_PROJECT_ID set and BOTY_TRACE_ENABLED unset', async () => {
    await withTraceEnv({ GCP_PROJECT_ID: 'fake-gcp-project' }, async () => {
      const captured: CapturedPost[] = [];
      const restore = stubFetch(captured);
      try {
        const ok = await exportVerifyCheckSpans({
          traceId: TRACE_ID,
          checks: [{ name: 'npm run typecheck', conclusion: 'passed' }],
        });
        expect(ok).toBe(true);
        expect(captured).toHaveLength(1);
        expect(captured[0]?.url).toBe(DEFAULT_TELEMETRY_ENDPOINT);
        expect(captured[0]?.headers['x-goog-user-project']).toBe('fake-gcp-project');
      } finally {
        restore();
      }
    });
  });

  it('stays off when BOTY_TRACE_ENABLED=false even with GCP_PROJECT_ID set', async () => {
    await withTraceEnv(
      { GCP_PROJECT_ID: 'fake-gcp-project', BOTY_TRACE_ENABLED: 'false' },
      async () => {
        const captured: CapturedPost[] = [];
        const restore = stubFetch(captured);
        try {
          const ok = await exportVerifyCheckSpans({
            traceId: TRACE_ID,
            checks: [{ name: 'npm run typecheck', conclusion: 'passed' }],
          });
          expect(ok).toBe(false);
          expect(captured).toHaveLength(0);
        } finally {
          restore();
        }
      },
    );
  });

  it('stays off locally when no GCP project is present', async () => {
    await withTraceEnv({}, async () => {
      const captured: CapturedPost[] = [];
      const restore = stubFetch(captured);
      try {
        const ok = await exportVerifyCheckSpans({
          traceId: TRACE_ID,
          checks: [{ name: 'npm run typecheck', conclusion: 'passed' }],
        });
        expect(ok).toBe(false);
        expect(captured).toHaveLength(0);
      } finally {
        restore();
      }
    });
  });
});
