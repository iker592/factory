import { describe, expect, it } from 'vitest';
import { promises as fs } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomBytes } from 'crypto';
import { DagValidator } from '../packages/sdk/src/dag-validator.js';
import { defaultTicketDag, runTicketDag } from '../packages/sdk/src/ticket-runner.js';
import { HfSpendGuard } from '../packages/sdk/src/hf-spend.js';
import { DocumentSpendLedger, MemorySpendDb } from '../packages/sdk/src/spend-ledger.js';
import type { DagSpec } from '../packages/sdk/src/dag-types.js';
import type { BoardEvent, EventSink } from '../packages/sdk/src/storage.js';
import type {
  CompletionRequest,
  CompletionResponse,
  Runtime,
  StreamEvent,
} from '../packages/sdk/src/runtime.js';

const QWEN = 'Qwen/Qwen4-35B-A3B';
const MILLION_IN = { inputTokens: 1_000_000, outputTokens: 0, cachedInputTokens: 0 };
const DECEMBER = new Date('2026-12-10T12:00:00.000Z');

class MemoryEvents implements EventSink {
  readonly events: BoardEvent[] = [];

  append(event: BoardEvent): Promise<void> {
    this.events.push(event);
    return Promise.resolve();
  }

  read(runId: string, fromSeq = 0): Promise<BoardEvent[]> {
    return Promise.resolve(this.events.filter(event => event.runId === runId && event.seq >= fromSeq));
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

describe('ticket DAG execution', () => {
  it('builds a valid default DAG for a ticket', () => {
    const validation = new DagValidator().validate(defaultTicketDag('ticket-1'));
    expect(validation.valid).toBe(true);
    expect(validation.errors).toEqual([]);
  });

  it('propagates execution.success === false as success: false / dag_failed', async () => {
    class FailingRuntime implements Runtime {
      getName(): string {
        return 'fake';
      }
      getModel(): string {
        return QWEN;
      }
      complete(): Promise<CompletionResponse> {
        return Promise.resolve({
          content: 'failure',
          usage: {
            promptTokens: 10,
            completionTokens: 5,
            totalTokens: 15,
          },
        });
      }
      streamComplete(_request: CompletionRequest, _onEvent: (event: StreamEvent) => void): Promise<CompletionResponse> {
        return this.complete();
      }
    }

    const testDir = join(tmpdir(), `ticket-fail-${randomBytes(4).toString('hex')}`);
    await fs.mkdir(testDir, { recursive: true });
    const runtime = new FailingRuntime();
    const node = (id: string, role: DagSpec['nodes'][number]['role']): DagSpec['nodes'][number] => ({
      id,
      role,
      task: id,
      fileScope: [`${id}.ts`],
      inputs: [],
      budget: { maxAttempts: 1, timeoutMs: 5000 },
    });

    try {
      const result = await runTicketDag('ticket-fail', {
        guard: new HfSpendGuard(new DocumentSpendLedger(new MemorySpendDb()), {
          capUsd: 50,
          now: (): Date => DECEMBER,
        }),
        nextCall: { model: QWEN, inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 },
        dag: {
          nodes: [node('b1', 'builder')],
          edges: [],
          maxParallelism: 1,
          totalBudgetCap: 1,
        },
        roleRuntimes: new Map([['builder', runtime]]),
        repoPath: testDir,
        boardPath: join(testDir, 'board.jsonl'),
      });

      expect(result).toEqual({
        started: true,
        ticketId: 'ticket-fail',
        success: false,
        stoppedReason: 'dag_failed',
      });
    } finally {
      await fs.rm(testDir, { recursive: true, force: true });
    }
  });

  it('goes from admission to run_done on a DagExecutor', async () => {
    const events = new MemoryEvents();
    const guard = new HfSpendGuard(new DocumentSpendLedger(new MemorySpendDb()), {
      capUsd: 0.06,
      now: (): Date => DECEMBER,
      events,
    });
    const runtime = new RecordingRuntime(QWEN);
    const testDir = join(tmpdir(), `ticket-dag-${randomBytes(4).toString('hex')}`);
    await fs.mkdir(testDir, { recursive: true });
    const node = (id: string, role: DagSpec['nodes'][number]['role']): DagSpec['nodes'][number] => ({
      id,
      role,
      task: id,
      fileScope: [`${id}.ts`],
      inputs: [],
      budget: { maxAttempts: 1, timeoutMs: 5000 },
    });
    const dag: DagSpec = {
      nodes: [node('b1', 'builder'), node('r1', 'reviewer')],
      edges: [{ from: 'b1', to: 'r1' }],
      maxParallelism: 1,
      totalBudgetCap: 2,
    };

    try {
      const result = await runTicketDag('ticket-1', {
        guard,
        nextCall: { model: QWEN, ...MILLION_IN },
        dag,
        roleRuntimes: new Map([
          ['builder', runtime],
          ['reviewer', runtime],
        ]),
        repoPath: testDir,
        boardPath: join(testDir, 'board.jsonl'),
      });

      expect(result).toEqual({
        started: true,
        ticketId: 'ticket-1',
        success: false,
        stoppedReason: 'budget_exceeded',
      });
      expect(runtime.calls).toEqual([QWEN]);
      expect(events.events.map(event => event.kind)).toEqual(['model_call', 'run_done']);
      expect(events.events[1]).toMatchObject({
        kind: 'run_done',
        reason: 'budget_exceeded',
        runId: 'ticket-1',
      });
    } finally {
      await fs.rm(testDir, { recursive: true, force: true });
    }
  });
});
