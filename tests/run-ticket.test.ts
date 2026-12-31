import { describe, expect, it, vi } from 'vitest';
import { HfSpendGuard } from '../packages/sdk/src/hf-spend.js';
import { DocumentSpendLedger, MemorySpendDb } from '../packages/sdk/src/spend-ledger.js';
import { HF_PRICES } from '../packages/sdk/src/hf-prices.js';
import type { BoardEvent, EventSink, StreamChunk, TranscriptStore } from '../packages/sdk/src/storage.js';
import type { RunStore, RunSummaryDoc } from '../packages/sdk/src/storage-gcp.js';
import type { CompletionRequest, CompletionResponse, Runtime, StreamEvent } from '../packages/sdk/src/runtime.js';
import {
  productionDeps,
  reconcileSpendAtStartup,
  runTicket,
  shouldExitNonZero,
} from '../packages/cli/src/run-ticket.js';
import { defaultTicketDag, readBotyExecutionMode } from '../packages/sdk/src/ticket-runner.js';
import { REQUIRED_CI_CHECKS } from '../packages/sdk/src/verify-gate.js';
import type { CheckGateOutcome } from '../packages/sdk/src/verify-gate.js';
import type { TicketDagDeps, TicketRunResult } from '../packages/sdk/src/ticket-runner.js';
import { RealNotionClient } from '../packages/sdk/src/notion-client.js';
import type { NotionClient, NotionTicket, NotionUpdateRequest } from '../packages/sdk/src/notion-client.js';
import { promises as fs } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomBytes } from 'crypto';

const QWEN = 'Qwen/Qwen4-35B-A3B';
const HEAD_SHA = 'abc123def456';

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

class MemoryRuns implements RunStore {
  readonly runs = new Map<string, RunSummaryDoc>();
  upsertRun(runId: string, data: Partial<RunSummaryDoc>): Promise<void> {
    const existing = this.runs.get(runId);
    this.runs.set(runId, { ...existing, ...data } as RunSummaryDoc);
    return Promise.resolve();
  }
}

/** RunStore that records EVERY upsert so tests can assert `passed` was never written. */
class RecordingRuns extends MemoryRuns {
  readonly writes: Array<Partial<RunSummaryDoc>> = [];
  override upsertRun(runId: string, data: Partial<RunSummaryDoc>): Promise<void> {
    this.writes.push(data);
    return super.upsertRun(runId, data);
  }
}

class MemoryTranscripts implements TranscriptStore {
  readonly results = new Map<string, unknown>();
  putChunk(_chunk: StreamChunk): Promise<void> {
    return Promise.resolve();
  }
  getChunks(): Promise<StreamChunk[]> {
    return Promise.resolve([]);
  }
  putResult(runId: string, nodeId: string, result: unknown): Promise<void> {
    this.results.set(`${runId}/${nodeId}`, result);
    return Promise.resolve();
  }
  getResult(runId: string, nodeId: string): Promise<unknown> {
    return Promise.resolve(this.results.get(`${runId}/${nodeId}`) ?? null);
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
      content: 'success',
      usage: {
        promptTokens: HF_PRICES.defaultNextCall.inputTokens,
        completionTokens: HF_PRICES.defaultNextCall.outputTokens,
        cachedTokens: 0,
        totalTokens: HF_PRICES.defaultNextCall.inputTokens + HF_PRICES.defaultNextCall.outputTokens,
      },
    });
  }
  streamComplete(request: CompletionRequest, _onEvent: (event: StreamEvent) => void): Promise<CompletionResponse> {
    return this.complete(request);
  }
}

class FailRuntime extends OkRuntime {
  override complete(): Promise<CompletionResponse> {
    return Promise.resolve({
      content: 'failure',
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    });
  }
}

describe('run-ticket exit code', () => {
  it('shouldExitNonZero is true when DAG fails', () => {
    const failed: TicketRunResult = {
      started: true,
      ticketId: 't1',
      success: false,
      stoppedReason: 'dag_failed',
    };
    expect(shouldExitNonZero(failed)).toBe(true);
  });

  it('shouldExitNonZero is false when DAG succeeds', () => {
    const ok: TicketRunResult = { started: true, ticketId: 't1', success: true };
    expect(shouldExitNonZero(ok)).toBe(false);
  });

  it('shouldExitNonZero is true when admission is refused', () => {
    const refused: TicketRunResult = {
      started: false,
      ticketId: 't1',
      reason: 'budget_exceeded',
      monthToDateUsd: 50,
      estimateUsd: 1,
      capUsd: 50,
    };
    expect(shouldExitNonZero(refused)).toBe(true);
  });

  it('runTicket returns success: false when the DAG fails', async () => {
    const testDir = join(tmpdir(), `run-ticket-${randomBytes(4).toString('hex')}`);
    await fs.mkdir(testDir, { recursive: true });
    const runtime = new FailRuntime();
    try {
      const result = await runTicket('ticket-x', {
        guard: new HfSpendGuard(new DocumentSpendLedger(new MemorySpendDb()), { capUsd: 50 }),
        nextCall: { model: QWEN, ...HF_PRICES.defaultNextCall },
        dag: {
          nodes: [{
            id: 'builder',
            role: 'builder',
            task: 'fail',
            fileScope: ['a.ts'],
            inputs: [],
            budget: { maxAttempts: 1, timeoutMs: 5000 },
          }],
          edges: [],
          maxParallelism: 1,
          totalBudgetCap: 1,
        },
        roleRuntimes: new Map([['builder', runtime]]),
        repoPath: testDir,
        boardPath: join(testDir, 'board.jsonl'),
      });
      expect(result.started).toBe(true);
      if (result.started) {
        expect(result.success).toBe(false);
      }
      expect(shouldExitNonZero(result)).toBe(true);
    } finally {
      await fs.rm(testDir, { recursive: true, force: true });
    }
  });
});

describe('productionDeps Firestore/GCS wiring', () => {
  it('wires runStore, eventSink, and transcriptStore via injectable factories', async () => {
    const originalEnv = process.env;
    process.env = {
      ...originalEnv,
      // gke mode: the pod runs remotely, so no implicit local CI commands run
      // against the temp repoPath; the mandatory GitHub CI gate is injected.
      BOTY_EXECUTION_MODE: 'gke',
      HF_API_KEY: 'test-hf',
      ANTHROPIC_API_KEY: 'test-anthropic',
      // No Notion in tests: productionDeps must not hit the real API.
      NOTION_TOKEN: '',
    };

    const runs = new MemoryRuns();
    const events = new MemoryEvents();
    const transcripts = new MemoryTranscripts();
    const guard = new HfSpendGuard(new DocumentSpendLedger(new MemorySpendDb()), {
      capUsd: 50,
      events,
    });

    try {
      const deps = await productionDeps('ticket-wire', {
        createRunPersistence: () => Promise.resolve({ eventSink: events, runStore: runs }),
        createTranscriptStore: () => Promise.resolve(transcripts),
        createGuard: () => Promise.resolve({
          guard,
          nextCall: { model: QWEN, ...HF_PRICES.defaultNextCall },
        }),
      });

      expect(deps.eventSink).toBe(events);
      expect(deps.runStore).toBe(runs);
      expect(deps.transcriptStore).toBe(transcripts);
      expect(deps.dag.nodes.map(n => n.id)).toEqual(
        defaultTicketDag('ticket-wire').nodes.map(n => n.id),
      );

      // Replace production HF runtimes with fakes so runTicketDag does not call the network.
      deps.roleRuntimes = new Map([
        ['builder', new OkRuntime()],
        ['verifier', new OkRuntime()],
        ['reviewer', new OkRuntime()],
      ]);
      // Keep costs tiny so three calls fit under the $50 cap with default tokens.
      deps.nextCall = { model: QWEN, inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 };
      for (const node of deps.dag.nodes) {
        node.budget = { maxAttempts: 1, timeoutMs: 5000 };
      }

      const result = await runTicket('ticket-wire', deps, {
        // Injected GitHub CI gate stands in for the real PR + check-runs flow
        // (no live API calls); it must be green before `passed` is written.
        createVerifyCi: () => (): Promise<CheckGateOutcome> =>
          Promise.resolve({
            passed: true,
            headSha: HEAD_SHA,
            codeReview: {
              status: 'completed',
              conclusion: 'success',
              reviewPosted: false,
              findings: [],
              note: 'no review was posted',
            },
          }),
      });
      expect(result).toEqual({ started: true, ticketId: 'ticket-wire', success: true });
      expect(runs.runs.get('ticket-wire')?.status).toBe('passed');
      expect(events.events.some(e => e.kind === 'dag_start')).toBe(true);
      expect(transcripts.results.has('ticket-wire/builder')).toBe(true);
      expect(transcripts.results.has('ticket-wire/verifier')).toBe(true);
      expect(transcripts.results.has('ticket-wire/reviewer')).toBe(true);
    } finally {
      process.env = originalEnv;
    }
  });

  it('does not call live GCP factories when overrides are supplied', async () => {
    const createPersistence = vi.fn(() => Promise.resolve({
      eventSink: new MemoryEvents(),
      runStore: new MemoryRuns(),
    }));
    const createTranscripts = vi.fn(() => Promise.resolve(new MemoryTranscripts()));
    const createGuard = vi.fn(() => Promise.resolve({
      guard: new HfSpendGuard(new DocumentSpendLedger(new MemorySpendDb()), { capUsd: 50 }),
      nextCall: { model: QWEN, ...HF_PRICES.defaultNextCall },
    }));

    const originalEnv = process.env;
    process.env = { ...originalEnv, HF_API_KEY: 'k', ANTHROPIC_API_KEY: 'k', NOTION_TOKEN: '' };
    try {
      await productionDeps('ticket-mock', {
        createRunPersistence: createPersistence,
        createTranscriptStore: createTranscripts,
        createGuard,
      });
      expect(createPersistence).toHaveBeenCalledOnce();
      expect(createTranscripts).toHaveBeenCalledOnce();
      expect(createGuard).toHaveBeenCalledOnce();
    } finally {
      process.env = originalEnv;
    }
  });

  it('reconciles usageUnknown reservations for the current AND previous month at startup', async () => {
    const db = new MemorySpendDb();
    const guard = new HfSpendGuard(new DocumentSpendLedger(db), {
      capUsd: 50,
      now: (): Date => new Date('2027-01-02T00:00:00.000Z'),
    });
    const months: string[] = [];
    const spy = vi.spyOn(guard, 'reconcileUnknownReservations').mockImplementation((input) => {
      months.push(input.month ?? '');
      return Promise.resolve({ settled: [], released: [], skipped: [] });
    });

    // January 2027: the previous month is December 2026 (year rollover).
    await reconcileSpendAtStartup(guard, new Date('2027-01-02T00:00:00.000Z'));
    expect(months).toEqual(['2027-01', '2026-12']);

    months.length = 0;
    await reconcileSpendAtStartup(guard, new Date('2026-12-10T12:00:00.000Z'));
    expect(months).toEqual(['2026-12', '2026-11']);
    spy.mockRestore();
  });

  it('productionDeps reconciles both months at startup and never crashes when reconcile fails', async () => {
    const db = new MemorySpendDb();
    const guard = new HfSpendGuard(new DocumentSpendLedger(db), { capUsd: 50 });
    const months: string[] = [];
    const spy = vi.spyOn(guard, 'reconcileUnknownReservations').mockImplementation((input) => {
      months.push(input.month ?? '');
      return Promise.reject(new Error('firestore unavailable'));
    });

    const originalEnv = process.env;
    process.env = { ...originalEnv, HF_API_KEY: 'k', ANTHROPIC_API_KEY: 'k', NOTION_TOKEN: '' };
    try {
      const deps = await productionDeps('ticket-reconcile', {
        createRunPersistence: () => Promise.resolve({ eventSink: new MemoryEvents(), runStore: new MemoryRuns() }),
        createTranscriptStore: () => Promise.resolve(new MemoryTranscripts()),
        createGuard: () => Promise.resolve({
          guard,
          nextCall: { model: QWEN, ...HF_PRICES.defaultNextCall },
        }),
      });
      expect(deps.guard).toBe(guard);
      expect(months).toHaveLength(2);
      expect(months[0]).toMatch(/^\d{4}-\d{2}$/);
      expect(months[1]).toMatch(/^\d{4}-\d{2}$/);
      expect(months[0]).not.toBe(months[1]);
    } finally {
      process.env = originalEnv;
      spy.mockRestore();
    }
  });

  it('fetches Notion ticket, builds real DAG, creates GitHub PR, and updates Notion', async () => {
    const testDir = join(tmpdir(), `run-ticket-pr-${randomBytes(4).toString('hex')}`);
    await fs.mkdir(testDir, { recursive: true });

    const originalEnv = process.env;
    process.env = {
      ...originalEnv,
      BOTY_EXECUTION_MODE: 'gke',
      GITHUB_TOKEN: 'ghp_fake_token',
      BOARD_PATH: join(testDir, 'board.jsonl'),
      REPO_PATH: testDir,
      // Fast CI-gate polling for the end-to-end test (no real 30s waits).
      BOTY_CI_POLL_INTERVAL_MS: '1',
      BOTY_CI_TIMEOUT_MS: '10',
    };

    const ticket: NotionTicket = {
      id: 'notion-page-123',
      title: 'Add /ping helper',
      repo: 'iker592/factory',
      description: 'Export ping() returning "pong" with a unit test.',
      type: 'feature',
      priority: 'P2',
      status: 'New',
      source: 'iker',
      created: '2026-12-22T00:00:00.000Z',
    };

    const updates: Array<{ id: string; update: NotionUpdateRequest }> = [];
    const notionClient: NotionClient = {
      queryNewTickets: () => Promise.resolve([]),
      getTicket: id => Promise.resolve(id === ticket.id ? ticket : null),
      updateTicket: (id, update) => {
        updates.push({ id, update });
        return Promise.resolve();
      },
    };

    let capturedContext:
      | { repo: string; branch: string; baseBranch: string; traceId?: string; guard?: unknown }
      | undefined;
    const checkedShas: string[] = [];
    const githubFetch = vi.fn((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      const checkMatch = /\/commits\/([^/]+)\/check-runs/.exec(url);
      if (checkMatch?.[1]) checkedShas.push(checkMatch[1]);
      if (method === 'GET' && url.includes('/compare/main...boty/ticket-notion-page-123')) {
        return Promise.resolve(new Response(JSON.stringify({ ahead_by: 1 }), { status: 200 }));
      }
      if (method === 'GET' && url.includes('/pulls?state=open')) {
        return Promise.resolve(new Response(JSON.stringify([]), { status: 200 }));
      }
      if (method === 'POST' && url === 'https://api.github.com/repos/iker592/factory/pulls') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              html_url: 'https://github.com/iker592/factory/pull/77',
              number: 77,
              head: { sha: HEAD_SHA },
            }),
            { status: 201 },
          ),
        );
      }
      if (method === 'GET' && url.includes(`/commits/${HEAD_SHA}/check-runs`)) {
        // Green GitHub CI check runs on the PR's exact head SHA.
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
        return Promise.resolve(new Response(JSON.stringify({ check_runs: checkRuns }), { status: 200 }));
      }
      if (method === 'GET' && (url.includes('/pulls/77/comments') || url.includes('/issues/77/comments'))) {
        return Promise.resolve(new Response(JSON.stringify([]), { status: 200 }));
      }
      if (method === 'GET' && url.includes('/pulls/77')) {
        // Fresh head SHA re-fetch after the builder finished (never stale).
        return Promise.resolve(
          new Response(JSON.stringify({ head: { sha: HEAD_SHA } }), { status: 200 }),
        );
      }
      return Promise.resolve(new Response('not found', { status: 404 }));
    });

    const runs = new MemoryRuns();
    const events = new MemoryEvents();
    const transcripts = new MemoryTranscripts();

    try {
      const result = await runTicket('notion-page-123', undefined, {
        createRunPersistence: () => Promise.resolve({ eventSink: events, runStore: runs }),
        createTranscriptStore: () => Promise.resolve(transcripts),
        createGuard: () => Promise.resolve({
          guard: new HfSpendGuard(new DocumentSpendLedger(new MemorySpendDb()), {
            capUsd: 50,
            events,
          }),
          nextCall: { model: QWEN, inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 },
        }),
        createRoleRuntimes: (_id, context) => {
          capturedContext = context;
          return new Map([
            ['builder', new OkRuntime()],
            ['verifier', new OkRuntime()],
            ['reviewer', new OkRuntime()],
          ]);
        },
        createNotionClient: () => notionClient,
        fetchFn: githubFetch,
      });

      expect(result).toEqual({
        started: true,
        ticketId: 'notion-page-123',
        success: true,
        prUrl: 'https://github.com/iker592/factory/pull/77',
      });
      expect(capturedContext?.repo).toBe('iker592/factory');
      expect(capturedContext?.branch).toBe('boty/ticket-notion-page-123');
      expect(capturedContext?.baseBranch).toBe('main');
      expect(capturedContext?.traceId).toMatch(/^[0-9a-f]{32}$/);
      // The spend guard is handed to the runtimes so pods reserve their cost limit.
      expect(capturedContext?.guard).toBeDefined();
      // The same trace id is persisted on runs/{runId} for Trace Explorer links.
      expect(runs.runs.get('notion-page-123')?.traceId).toBe(capturedContext?.traceId);
      // The mandatory GitHub CI gate ran against the PR head SHA.
      expect(checkedShas.length).toBeGreaterThan(0);
      expect(checkedShas.every(sha => sha === HEAD_SHA)).toBe(true);
      expect(runs.runs.get('notion-page-123')?.title).toBe('Add /ping helper');
      expect(runs.runs.get('notion-page-123')?.repo).toBe('iker592/factory');
      expect(updates).toEqual([
        {
          id: 'notion-page-123',
          update: {
            status: 'PR open',
            pr: 'https://github.com/iker592/factory/pull/77',
            runId: 'notion-page-123',
          },
        },
      ]);
    } finally {
      process.env = originalEnv;
      await fs.rm(testDir, { recursive: true, force: true });
    }
  });

  it('RealNotionClient works with NOTION_TOKEN only and joins multi-fragment rich_text', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            id: 'page-1',
            properties: {
              Title: { title: [{ plain_text: 'Fix ' }, { plain_text: 'bug' }] },
              Description: { rich_text: [{ plain_text: 'Run ' }, { plain_text: 'npm test' }] },
              Repo: { rich_text: [{ plain_text: 'iker592/factory' }] },
            },
          }),
          { status: 200 },
        ),
      ),
    );

    try {
      const client = new RealNotionClient('secret_token');
      const ticket = await client.getTicket('page-1');
      expect(ticket?.title).toBe('Fix bug');
      expect(ticket?.description).toBe('Run npm test');
      expect(ticket?.repo).toBe('iker592/factory');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('fail-closed verification (PR #26 findings)', () => {
  function checkRunsFor(headSha: string, failingCheck?: string): unknown[] {
    return REQUIRED_CI_CHECKS.map((name, index) => ({
      id: 1000 + index,
      name,
      status: 'completed',
      conclusion: name === failingCheck ? 'failure' : 'success',
      app: { slug: 'github-actions' },
      check_suite: { id: 100 },
      started_at: '2026-12-22T00:00:00Z',
      completed_at: '2026-12-22T00:05:00Z',
    })).map(run => ({ ...run, commit_sha: headSha }));
  }

  /** Shared GitHub API mock: compare -> list PRs -> create/reuse PR -> fresh head SHA -> check-runs. */
  function makeGithubFetch(options: {
    prNumber: number;
    prHeadSha: string;
    freshHeadSha: string;
    failingCheck?: string;
    existingOpenPr?: boolean;
  }): typeof fetch {
    return ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.includes('/compare/main...boty/ticket-')) {
        return Promise.resolve(new Response(JSON.stringify({ ahead_by: 1 }), { status: 200 }));
      }
      if (method === 'GET' && url.includes('/pulls?state=open')) {
        return Promise.resolve(
          new Response(
            JSON.stringify(
              options.existingOpenPr
                ? [
                    {
                      html_url: `https://github.com/iker592/factory/pull/${options.prNumber}`,
                      number: options.prNumber,
                      head: { sha: options.prHeadSha },
                    },
                  ]
                : [],
            ),
            { status: 200 },
          ),
        );
      }
      if (method === 'POST' && url === 'https://api.github.com/repos/iker592/factory/pulls') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              html_url: `https://github.com/iker592/factory/pull/${options.prNumber}`,
              number: options.prNumber,
              head: { sha: options.prHeadSha },
            }),
            { status: 201 },
          ),
        );
      }
      if (method === 'GET' && url.includes(`/pulls/${options.prNumber}`)) {
        // The gate ALWAYS re-fetches the FRESH head SHA after the builder ran.
        return Promise.resolve(
          new Response(JSON.stringify({ head: { sha: options.freshHeadSha } }), { status: 200 }),
        );
      }
      if (method === 'GET' && url.includes(`/commits/${options.freshHeadSha}/check-runs`)) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ check_runs: checkRunsFor(options.freshHeadSha, options.failingCheck) }),
            { status: 200 },
          ),
        );
      }
      if (method === 'GET' && (url.includes(`/pulls/${options.prNumber}/comments`) || url.includes(`/issues/${options.prNumber}/comments`))) {
        return Promise.resolve(new Response(JSON.stringify([]), { status: 200 }));
      }
      return Promise.resolve(new Response('not found', { status: 404 }));
    });
  }

  async function makeDeps(
    ticketId: string,
    runs: RecordingRuns,
    events: MemoryEvents,
    transcripts: MemoryTranscripts,
  ): Promise<TicketDagDeps> {
    // Force 'gke' execution mode for these end-to-end gate tests: the GitHub CI
    // gate is the mandatory check, and local verification must NEVER run real
    // CI commands against the fake /tmp repo paths (it would fail closed with
    // ci_failed before the CI gate is ever reached).
    process.env['BOTY_EXECUTION_MODE'] = 'gke';
    // No Notion in these tests: productionDeps must not hit the real API.
    delete process.env['NOTION_TOKEN'];
    if (readBotyExecutionMode() !== 'gke') {
      throw new Error('test setup failed: BOTY_EXECUTION_MODE did not take effect');
    }
    return productionDeps(ticketId, {
      createRunPersistence: () => Promise.resolve({ eventSink: events, runStore: runs }),
      createTranscriptStore: () => Promise.resolve(transcripts),
      createGuard: () =>
        Promise.resolve({
          guard: new HfSpendGuard(new DocumentSpendLedger(new MemorySpendDb()), { capUsd: 50, events }),
          nextCall: { model: QWEN, inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 },
        }),
      createRoleRuntimes: () =>
        new Map([
          ['builder', new OkRuntime()],
          ['verifier', new OkRuntime()],
          ['reviewer', new OkRuntime()],
        ]),
    });
  }

  it('PR #24 regression: a red test-python check on the final head SHA NEVER records passed', async () => {
    const originalEnv = process.env;
    process.env = {
      ...originalEnv,
      BOTY_EXECUTION_MODE: 'gke',
      GITHUB_TOKEN: 'ghp_fake_token',
      BOARD_PATH: '/tmp/fail-closed-board.jsonl',
      REPO_PATH: '/tmp/fail-closed-repo',
      // Fast CI-gate polling for the end-to-end test (no real 30s waits).
      BOTY_CI_POLL_INTERVAL_MS: '1',
      BOTY_CI_TIMEOUT_MS: '10',
    };
    const runs = new RecordingRuns();
    const events = new MemoryEvents();
    const transcripts = new MemoryTranscripts();
    try {
      const deps = await makeDeps('ticket-fail-closed', runs, events, transcripts);
      // Fresh ticket: no existing PR before the DAG runs; ensureGitHubPullRequest
      // creates one whose final head SHA has a RED test-python check.
      const result = await runTicket('ticket-fail-closed', deps, {
        fetchFn: makeGithubFetch({
          prNumber: 77,
          prHeadSha: 'finalsha000',
          freshHeadSha: 'finalsha000',
          failingCheck: 'test-python',
        }),
      });
      expect(result.started).toBe(true);
      if (result.started) {
        expect(result.success).toBe(false);
        if (!result.success) {
          // A finished RED test-python check is a definitive CI failure:
          // the gate must report ci_failed (not ci_timeout) so the repair
          // loop can feed the failure back to the builder.
          expect(result.stoppedReason).toBe('ci_failed');
        }
      }
      // runStore NEVER received status 'passed' in ANY write.
      expect(runs.writes.some(write => write.status === 'passed')).toBe(false);
      expect(runs.runs.get('ticket-fail-closed')?.status).toBe('failed');
    } finally {
      process.env = originalEnv;
    }
  });

  it('missing GITHUB_TOKEN fails closed: success is false and status is failed, never passed', async () => {
    const originalEnv = process.env;
    delete process.env['GITHUB_TOKEN'];
    process.env = {
      ...process.env,
      BOTY_EXECUTION_MODE: 'gke',
      BOARD_PATH: '/tmp/fail-closed-board.jsonl',
      REPO_PATH: '/tmp/fail-closed-repo',
    };
    const runs = new RecordingRuns();
    const events = new MemoryEvents();
    const transcripts = new MemoryTranscripts();
    try {
      const deps = await makeDeps('ticket-no-token', runs, events, transcripts);
      // No custom verifyCi override: the production fail-closed gate runs.
      const result = await runTicket('ticket-no-token', deps);
      expect(result.started).toBe(true);
      if (result.started) {
        expect(result.success).toBe(false);
      }
      expect(runs.writes.some(write => write.status === 'passed')).toBe(false);
      expect(runs.runs.get('ticket-no-token')?.status).toBe('failed');
    } finally {
      process.env = originalEnv;
    }
  });

  it('stale pre-build SHA is never checked: the gate verifies the NEW head SHA and fails closed', async () => {
    const originalEnv = process.env;
    process.env = {
      ...originalEnv,
      BOTY_EXECUTION_MODE: 'gke',
      GITHUB_TOKEN: 'ghp_fake_token',
      BOARD_PATH: '/tmp/fail-closed-board.jsonl',
      REPO_PATH: '/tmp/fail-closed-repo',
      // Fast CI-gate polling for the end-to-end test (no real 30s waits).
      BOTY_CI_POLL_INTERVAL_MS: '1',
      BOTY_CI_TIMEOUT_MS: '10',
    };
    const runs = new RecordingRuns();
    const events = new MemoryEvents();
    const transcripts = new MemoryTranscripts();
    const staleSha = 'stale0000prebuild';
    const freshSha = 'fresh0000postbuild';
    const checkedShas: string[] = [];
    const githubFetch = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const match = /\/commits\/([^/]+)\/check-runs/.exec(url);
      if (match?.[1]) checkedShas.push(match[1]);
      return makeGithubFetch({
        prNumber: 88,
        prHeadSha: staleSha,
        freshHeadSha: freshSha,
        failingCheck: 'test-python',
        existingOpenPr: true,
      })(input, init);
    }) as typeof fetch;
    try {
      const deps = await makeDeps('ticket-stale-sha', runs, events, transcripts);
      // A PR already exists with an OLDER pre-build SHA where all six checks
      // were green; after the builder runs, GET /pulls/{number} returns a NEW
      // head SHA whose test-python check is red.
      const result = await runTicket('ticket-stale-sha', deps, { fetchFn: githubFetch });
      // The gate must check the NEW head SHA, never the stale pre-build one.
      expect(checkedShas.length).toBeGreaterThan(0);
      expect(checkedShas.every(sha => sha === freshSha)).toBe(true);
      expect(checkedShas).not.toContain(staleSha);
      expect(result.started).toBe(true);
      if (result.started) {
        expect(result.success).toBe(false);
        if (!result.success) {
          // The fresh head SHA has a completed RED test-python check: the
          // gate result must be ci_failed (red completed check), not
          // ci_timeout.
          expect(result.stoppedReason).toBe('ci_failed');
        }
      }
      expect(runs.writes.some(write => write.status === 'passed')).toBe(false);
      expect(runs.runs.get('ticket-stale-sha')?.status).toBe('failed');
    } finally {
      process.env = originalEnv;
    }
  });

  it('green CI gate on the fresh head SHA still records passed (control case)', async () => {
    const originalEnv = process.env;
    process.env = {
      ...originalEnv,
      BOTY_EXECUTION_MODE: 'gke',
      GITHUB_TOKEN: 'ghp_fake_token',
      BOARD_PATH: '/tmp/fail-closed-board.jsonl',
      REPO_PATH: '/tmp/fail-closed-repo',
      // Fast CI-gate polling for the end-to-end test (no real 30s waits).
      BOTY_CI_POLL_INTERVAL_MS: '1',
      BOTY_CI_TIMEOUT_MS: '10',
    };
    const runs = new RecordingRuns();
    const events = new MemoryEvents();
    const transcripts = new MemoryTranscripts();
    try {
      const deps = await makeDeps('ticket-green-e2e', runs, events, transcripts);
      const result = await runTicket('ticket-green-e2e', deps, {
        fetchFn: makeGithubFetch({
          prNumber: 99,
          prHeadSha: 'greensha000',
          freshHeadSha: 'greensha000',
        }),
      });
      expect(result).toEqual({
        started: true,
        ticketId: 'ticket-green-e2e',
        success: true,
        prUrl: 'https://github.com/iker592/factory/pull/99',
      });
      expect(runs.runs.get('ticket-green-e2e')?.status).toBe('passed');
    } finally {
      process.env = originalEnv;
    }
  });
});
