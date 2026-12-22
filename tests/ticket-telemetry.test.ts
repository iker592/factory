import { describe, expect, it } from 'vitest';
import { promises as fs } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomBytes } from 'crypto';
import { HfSpendGuard } from '../packages/sdk/src/hf-spend.js';
import { DocumentSpendLedger, MemorySpendDb } from '../packages/sdk/src/spend-ledger.js';
import { HF_PRICES } from '../packages/sdk/src/hf-prices.js';
import type { BoardEvent, EventSink } from '../packages/sdk/src/storage.js';
import type { RunStore, RunSummaryDoc } from '../packages/sdk/src/storage-gcp.js';
import type {
  CompletionRequest,
  CompletionResponse,
  Runtime,
  StreamEvent,
} from '../packages/sdk/src/runtime.js';
import { resolveRunRepo, runTicketDag } from '../packages/sdk/src/ticket-runner.js';

const QWEN = 'Qwen/Qwen4-35B-A3B';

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
  readonly writes: Array<Partial<RunSummaryDoc>> = [];
  upsertRun(runId: string, data: Partial<RunSummaryDoc>): Promise<void> {
    this.writes.push({ ...data });
    const existing = this.runs.get(runId);
    this.runs.set(runId, { ...existing, ...data } as RunSummaryDoc);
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
      content: 'success',
      usage: {
        promptTokens: 100,
        completionTokens: 20,
        cachedTokens: 5,
        totalTokens: 120,
      },
    });
  }
  streamComplete(request: CompletionRequest, _onEvent: (event: StreamEvent) => void): Promise<CompletionResponse> {
    return this.complete(request);
  }
}

describe('ticket run telemetry', () => {
  it('preserves createdAt on finalize and does not rewrite it with finishedAt', async () => {
    const testDir = join(tmpdir(), `telem-created-${randomBytes(4).toString('hex')}`);
    await fs.mkdir(testDir, { recursive: true });
    const runs = new MemoryRuns();

    try {
      const result = await runTicketDag('ticket-created', {
        guard: new HfSpendGuard(new DocumentSpendLedger(new MemorySpendDb()), { capUsd: 50 }),
        nextCall: { model: QWEN, inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 },
        dag: {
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
        },
        roleRuntimes: new Map([['builder', new OkRuntime()]]),
        repoPath: testDir,
        boardPath: join(testDir, 'board.jsonl'),
        runStore: runs,
      });

      expect(result).toEqual({ started: true, ticketId: 'ticket-created', success: true });
      expect(runs.writes[0]).toMatchObject({
        status: 'running',
        createdAt: expect.any(String) as string,
      });
      const startedAt = runs.writes[0]?.createdAt;
      expect(startedAt).toBeDefined();
      // Finish patch must not include createdAt
      expect(runs.writes[1]).toMatchObject({
        status: 'passed',
        finishedAt: expect.any(String) as string,
      });
      expect(runs.writes[1]).not.toHaveProperty('createdAt');

      const doc = runs.runs.get('ticket-created');
      expect(doc?.createdAt).toBe(startedAt);
      expect(doc?.finishedAt).toBeDefined();
      expect(doc?.status).toBe('passed');
    } finally {
      await fs.rm(testDir, { recursive: true, force: true });
    }
  });

  it('populates repo from REPO_URL or ticket repoPath (never unknown)', async () => {
    const testDir = join(tmpdir(), `telem-repo-${randomBytes(4).toString('hex')}`);
    await fs.mkdir(testDir, { recursive: true });
    const runs = new MemoryRuns();
    const previousUrl = process.env['REPO_URL'];
    const previousPath = process.env['REPO_PATH'];
    delete process.env['REPO_URL'];
    delete process.env['REPO_PATH'];

    try {
      expect(resolveRunRepo(testDir)).toBe(testDir);

      process.env['REPO_URL'] = 'https://github.com/iker592/factory';
      expect(resolveRunRepo('/workspace/repo')).toBe('https://github.com/iker592/factory');

      await runTicketDag('ticket-repo', {
        guard: new HfSpendGuard(new DocumentSpendLedger(new MemorySpendDb()), { capUsd: 50 }),
        nextCall: { model: QWEN, inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 },
        dag: {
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
        },
        roleRuntimes: new Map([['builder', new OkRuntime()]]),
        repoPath: testDir,
        boardPath: join(testDir, 'board.jsonl'),
        runStore: runs,
      });

      expect(runs.runs.get('ticket-repo')?.repo).toBe('https://github.com/iker592/factory');
      expect(runs.runs.get('ticket-repo')?.repo).not.toBe('unknown');
      expect(runs.runs.get('ticket-repo')?.repo).not.toBe('');
    } finally {
      if (previousUrl === undefined) delete process.env['REPO_URL'];
      else process.env['REPO_URL'] = previousUrl;
      if (previousPath === undefined) delete process.env['REPO_PATH'];
      else process.env['REPO_PATH'] = previousPath;
      await fs.rm(testDir, { recursive: true, force: true });
    }
  });

  it('writes model_call event data with nodeId, model, tokens, and usd', async () => {
    const testDir = join(tmpdir(), `telem-mcall-${randomBytes(4).toString('hex')}`);
    await fs.mkdir(testDir, { recursive: true });
    const events = new MemoryEvents();
    const guard = new HfSpendGuard(new DocumentSpendLedger(new MemorySpendDb()), {
      capUsd: 50,
      events,
    });

    try {
      const result = await runTicketDag('ticket-mcall', {
        guard,
        nextCall: { model: QWEN, ...HF_PRICES.defaultNextCall },
        dag: {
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
        },
        roleRuntimes: new Map([['builder', new OkRuntime()]]),
        repoPath: testDir,
        boardPath: join(testDir, 'board.jsonl'),
      });

      expect(result.started).toBe(true);
      const modelCalls = events.events.filter(e => e.kind === 'model_call');
      expect(modelCalls.length).toBeGreaterThanOrEqual(1);
      expect(modelCalls[0]).toMatchObject({
        kind: 'model_call',
        nodeId: 'builder',
        data: {
          nodeId: 'builder',
          model: QWEN,
          inputTokens: 100,
          outputTokens: 20,
          cachedInputTokens: 5,
          usd: expect.any(Number) as number,
        },
      });
      const data = modelCalls[0]?.['data'] as { usd: number };
      expect(data.usd).toBeGreaterThan(0);

      const board = await fs.readFile(join(testDir, 'board.jsonl'), 'utf-8');
      const boardCall = board
        .trim()
        .split('\n')
        .map(line => JSON.parse(line) as { type: string; data?: Record<string, unknown> })
        .find(e => e.type === 'model_call');
      expect(boardCall?.data).toMatchObject({
        nodeId: 'builder',
        model: QWEN,
        inputTokens: 100,
        outputTokens: 20,
        usd: expect.any(Number) as number,
      });
    } finally {
      await fs.rm(testDir, { recursive: true, force: true });
    }
  });
});
