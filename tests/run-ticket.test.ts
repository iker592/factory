import { describe, expect, it, vi } from 'vitest';
import { HfSpendGuard } from '../packages/sdk/src/hf-spend.js';
import { DocumentSpendLedger, MemorySpendDb } from '../packages/sdk/src/spend-ledger.js';
import { HF_PRICES } from '../packages/sdk/src/hf-prices.js';
import type { BoardEvent, EventSink, StreamChunk, TranscriptStore } from '../packages/sdk/src/storage.js';
import type { RunStore, RunSummaryDoc } from '../packages/sdk/src/storage-gcp.js';
import type { CompletionRequest, CompletionResponse, Runtime, StreamEvent } from '../packages/sdk/src/runtime.js';
import {
  productionDeps,
  runTicket,
  shouldExitNonZero,
} from '../packages/cli/src/run-ticket.js';
import { defaultTicketDag } from '../packages/sdk/src/ticket-runner.js';
import { REQUIRED_CI_CHECKS } from '../packages/sdk/src/verify-gate.js';
import type { TicketRunResult } from '../packages/sdk/src/ticket-runner.js';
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
      HF_API_KEY: 'test-hf',
      ANTHROPIC_API_KEY: 'test-anthropic',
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
        createVerifyLocal: () => (): Promise<{ passed: boolean; results: []; failures: [] }> =>
          Promise.resolve({ passed: true, results: [], failures: [] }),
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
    process.env = { ...originalEnv, HF_API_KEY: 'k', ANTHROPIC_API_KEY: 'k' };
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

  it('fetches Notion ticket, builds real DAG, creates GitHub PR, and updates Notion', async () => {
    const testDir = join(tmpdir(), `run-ticket-pr-${randomBytes(4).toString('hex')}`);
    await fs.mkdir(testDir, { recursive: true });

    const originalEnv = process.env;
    process.env = {
      ...originalEnv,
      GITHUB_TOKEN: 'ghp_fake_token',
      BOARD_PATH: join(testDir, 'board.jsonl'),
      REPO_PATH: testDir,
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

    let capturedContext: { repo: string; branch: string; baseBranch: string } | undefined;
    const githubFetch = vi.fn((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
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
        createVerifyLocal: () => (): Promise<{ passed: boolean; results: []; failures: [] }> =>
          Promise.resolve({ passed: true, results: [], failures: [] }),
      });

      expect(result).toEqual({
        started: true,
        ticketId: 'notion-page-123',
        success: true,
        prUrl: 'https://github.com/iker592/factory/pull/77',
      });
      expect(capturedContext).toEqual({
        repo: 'iker592/factory',
        branch: 'boty/ticket-notion-page-123',
        baseBranch: 'main',
      });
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
