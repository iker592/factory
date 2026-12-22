import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { DagExecutor } from '../packages/sdk/src/dag-executor.js';
import type { DagSpec, DagNode } from '../packages/sdk/src/dag-types.js';
import type { Runtime, CompletionRequest, CompletionResponse, StreamEvent } from '../packages/sdk/src/runtime.js';
import type { BoardEvent, EventSink, TranscriptStore, StreamChunk } from '../packages/sdk/src/storage.js';
import { promises as fs } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomBytes } from 'crypto';

class FakeDagRuntime implements Runtime {
  private shouldSucceed: Map<string, boolean>;
  private executionOrder: string[];
  private name: string;

  constructor(name: string, shouldSucceed: Map<string, boolean>, executionOrder: string[]) {
    this.name = name;
    this.shouldSucceed = shouldSucceed;
    this.executionOrder = executionOrder;
  }

  getName(): string {
    return this.name;
  }

  getModel(): string {
    return `${this.name}-model`;
  }

  complete(request: CompletionRequest): Promise<CompletionResponse> {
    const taskMatch = request.messages[0]?.content.match(/Task: Task for (\w+)/);
    const nodeId = taskMatch?.[1] ?? 'unknown';
    
    this.executionOrder.push(nodeId);
    
    const shouldSucceed = this.shouldSucceed.get(nodeId) ?? true;
    
    return Promise.resolve({
      content: shouldSucceed ? 'success' : 'failure',
      usage: {
        promptTokens: 10,
        completionTokens: 5,
        totalTokens: 15,
      },
    });
  }

  streamComplete(_request: CompletionRequest, _onEvent: (event: StreamEvent) => void): Promise<CompletionResponse> {
    return this.complete(_request);
  }
}

function createNode(id: string, role: 'builder' | 'verifier' | 'reviewer', fileScope: string[]): DagNode {
  return {
    id,
    role,
    task: `Task for ${id}`,
    fileScope,
    inputs: [],
    budget: { maxAttempts: 2, timeoutMs: 5000 },
  };
}

describe('DagExecutor', () => {
  let testDir: string;
  let boardPath: string;

  beforeEach(async () => {
    testDir = join(tmpdir(), `dag-test-${randomBytes(8).toString('hex')}`);
    await fs.mkdir(testDir, { recursive: true });
    boardPath = join(testDir, 'board.jsonl');
  });

  afterEach(async () => {
    await fs.rm(testDir, { recursive: true, force: true });
  });

  describe('topological ordering', () => {
    it('should execute nodes in topological order', async () => {
      const executionOrder: string[] = [];
      const successes = new Map([
        ['b1', true],
        ['v1', true],
        ['r1', true],
      ]);
      const model = new FakeDagRuntime("fake-runtime", successes, executionOrder);
      const roleRuntimes = new Map([
        ['builder', model],
        ['verifier', model],
        ['reviewer', model],
      ]);

      const dag: DagSpec = {
        nodes: [
          createNode('b1', 'builder', ['src/a.ts']),
          createNode('v1', 'verifier', ['src/a.ts']),
          createNode('r1', 'reviewer', ['src/']),
        ],
        edges: [
          { from: 'b1', to: 'v1' },
          { from: 'v1', to: 'r1' },
        ],
        maxParallelism: 1,
        totalBudgetCap: 10,
      };

      const executor = new DagExecutor({
        repoPath: testDir,
        boardPath,
        roleRuntimes,
      });

      const result = await executor.execute(dag);

      expect(result.success).toBe(true);
      expect(executionOrder).toEqual(['b1', 'v1', 'r1']);
    });

    it('should respect dependencies in complex DAG', async () => {
      const executionOrder: string[] = [];
      const successes = new Map([
        ['b1', true],
        ['b2', true],
        ['v1', true],
        ['v2', true],
        ['r1', true],
      ]);
      const model = new FakeDagRuntime("fake-runtime", successes, executionOrder);
      const roleRuntimes = new Map([
        ['builder', model],
        ['verifier', model],
        ['reviewer', model],
      ]);

      const dag: DagSpec = {
        nodes: [
          createNode('b1', 'builder', ['src/a.ts']),
          createNode('b2', 'builder', ['src/b.ts']),
          createNode('v1', 'verifier', ['src/a.ts']),
          createNode('v2', 'verifier', ['src/b.ts']),
          createNode('r1', 'reviewer', ['src/']),
        ],
        edges: [
          { from: 'b1', to: 'v1' },
          { from: 'b2', to: 'v2' },
          { from: 'v1', to: 'r1' },
          { from: 'v2', to: 'r1' },
        ],
        maxParallelism: 1,
        totalBudgetCap: 15,
      };

      const executor = new DagExecutor({
        repoPath: testDir,
        boardPath,
        roleRuntimes,
      });

      const result = await executor.execute(dag);

      expect(result.success).toBe(true);
      
      const b1Index = executionOrder.indexOf('b1');
      const b2Index = executionOrder.indexOf('b2');
      const v1Index = executionOrder.indexOf('v1');
      const v2Index = executionOrder.indexOf('v2');
      const r1Index = executionOrder.indexOf('r1');

      expect(b1Index).toBeLessThan(v1Index);
      expect(b2Index).toBeLessThan(v2Index);
      expect(v1Index).toBeLessThan(r1Index);
      expect(v2Index).toBeLessThan(r1Index);
    });
  });

  describe('parallelism', () => {
    it('should execute independent nodes in parallel', async () => {
      const executionOrder: string[] = [];
      const startTimes = new Map<string, number>();
      
      class TimedFakeRuntime implements Runtime {
        constructor(private role: string) {}
        
        getName(): string {
          return `timed-${this.role}`;
        }
        
        getModel(): string {
          return `${this.role}-model`;
        }
        
        async complete(_request: CompletionRequest): Promise<CompletionResponse> {
          startTimes.set(this.role, Date.now());
          executionOrder.push(this.role);
          await new Promise(resolve => setTimeout(resolve, 50));
          return {
            content: 'success',
            usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
          };
        }
        
        async streamComplete(request: CompletionRequest, _onEvent: (event: StreamEvent) => void): Promise<CompletionResponse> {
          return this.complete(request);
        }
      }

      const roleRuntimes = new Map([
        ['builder', new TimedFakeRuntime('any')],
        ['verifier', new TimedFakeRuntime('any')],
        ['reviewer', new TimedFakeRuntime('any')],
      ]);

      const dag: DagSpec = {
        nodes: [
          createNode('b1', 'builder', ['src/a.ts']),
          createNode('b2', 'builder', ['src/b.ts']),
          createNode('v1', 'verifier', ['src/a.ts']),
          createNode('v2', 'verifier', ['src/b.ts']),
          createNode('r1', 'reviewer', ['src/']),
        ],
        edges: [
          { from: 'b1', to: 'v1' },
          { from: 'b2', to: 'v2' },
          { from: 'v1', to: 'r1' },
          { from: 'v2', to: 'r1' },
        ],
        maxParallelism: 4,
        totalBudgetCap: 15,
      };

      const executor = new DagExecutor({
        repoPath: testDir,
        boardPath,
        roleRuntimes,
      });

      const result = await executor.execute(dag);

      expect(result.success).toBe(true);
      
      const b1Start = startTimes.get('b1') ?? 0;
      const b2Start = startTimes.get('b2') ?? 0;
      
      expect(Math.abs(b1Start - b2Start)).toBeLessThan(100);
    }, 10000);

    it('should respect max parallelism limit', async () => {
      const concurrent = new Map<number, number>();
      let maxConcurrent = 0;
      let currentConcurrent = 0;

      class ConcurrencyTrackingRuntime implements Runtime {
        constructor(private role: string) {}
        
        getName(): string {
          return `concurrent-${this.role}`;
        }
        
        getModel(): string {
          return `${this.role}-model`;
        }
        
        async complete(_request: CompletionRequest): Promise<CompletionResponse> {
          currentConcurrent++;
          maxConcurrent = Math.max(maxConcurrent, currentConcurrent);
          concurrent.set(Date.now(), currentConcurrent);
          
          await new Promise(resolve => setTimeout(resolve, 100));
          
          currentConcurrent--;
          return {
            content: 'success',
            usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
          };
        }
        
        async streamComplete(request: CompletionRequest, _onEvent: (event: StreamEvent) => void): Promise<CompletionResponse> {
          return this.complete(request);
        }
      }

      const roleRuntimes = new Map([
        ['builder', new ConcurrencyTrackingRuntime('any')],
        ['verifier', new ConcurrencyTrackingRuntime('any')],
        ['reviewer', new ConcurrencyTrackingRuntime('any')],
      ]);

      const dag: DagSpec = {
        nodes: [
          createNode('b1', 'builder', ['src/a.ts']),
          createNode('b2', 'builder', ['src/b.ts']),
          createNode('b3', 'builder', ['src/c.ts']),
          createNode('b4', 'builder', ['src/d.ts']),
          createNode('v1', 'verifier', ['src/a.ts']),
          createNode('v2', 'verifier', ['src/b.ts']),
          createNode('v3', 'verifier', ['src/c.ts']),
          createNode('v4', 'verifier', ['src/d.ts']),
          createNode('r1', 'reviewer', ['src/']),
        ],
        edges: [
          { from: 'b1', to: 'v1' },
          { from: 'b2', to: 'v2' },
          { from: 'b3', to: 'v3' },
          { from: 'b4', to: 'v4' },
          { from: 'v1', to: 'r1' },
          { from: 'v2', to: 'r1' },
          { from: 'v3', to: 'r1' },
          { from: 'v4', to: 'r1' },
        ],
        maxParallelism: 2,
        totalBudgetCap: 20,
      };

      const executor = new DagExecutor({
        repoPath: testDir,
        boardPath,
        roleRuntimes,
      });

      await executor.execute(dag);

      expect(maxConcurrent).toBeLessThanOrEqual(2);
    }, 10000);
  });

  describe('failure handling', () => {
    it('should mark DAG as failed when a node fails', async () => {
      const executionOrder: string[] = [];
      const successes = new Map([
        ['b1', false],
        ['v1', true],
        ['r1', true],
      ]);
      const model = new FakeDagRuntime("fake-runtime", successes, executionOrder);
      const roleRuntimes = new Map([
        ['builder', model],
        ['verifier', model],
        ['reviewer', model],
      ]);

      const dag: DagSpec = {
        nodes: [
          createNode('b1', 'builder', ['src/a.ts']),
          createNode('v1', 'verifier', ['src/a.ts']),
          createNode('r1', 'reviewer', ['src/']),
        ],
        edges: [
          { from: 'b1', to: 'v1' },
          { from: 'v1', to: 'r1' },
        ],
        maxParallelism: 4,
        totalBudgetCap: 10,
      };

      const executor = new DagExecutor({
        repoPath: testDir,
        boardPath,
        roleRuntimes,
      });

      const result = await executor.execute(dag);

      expect(result.success).toBe(false);
      expect(executionOrder).toContain('b1');
      expect(executionOrder).not.toContain('v1');
      expect(executionOrder).not.toContain('r1');
    });

    it('should skip downstream nodes when upstream fails', async () => {
      const executionOrder: string[] = [];
      const successes = new Map([
        ['b1', true],
        ['b2', false],
        ['v1', true],
        ['v2', true],
        ['r1', true],
      ]);
      const model = new FakeDagRuntime("fake-runtime", successes, executionOrder);
      const roleRuntimes = new Map([
        ['builder', model],
        ['verifier', model],
        ['reviewer', model],
      ]);

      const dag: DagSpec = {
        nodes: [
          createNode('b1', 'builder', ['src/a.ts']),
          createNode('b2', 'builder', ['src/b.ts']),
          createNode('v1', 'verifier', ['src/a.ts']),
          createNode('v2', 'verifier', ['src/b.ts']),
          createNode('r1', 'reviewer', ['src/']),
        ],
        edges: [
          { from: 'b1', to: 'v1' },
          { from: 'b2', to: 'v2' },
          { from: 'v1', to: 'r1' },
          { from: 'v2', to: 'r1' },
        ],
        maxParallelism: 4,
        totalBudgetCap: 15,
      };

      const executor = new DagExecutor({
        repoPath: testDir,
        boardPath,
        roleRuntimes,
      });

      const result = await executor.execute(dag);

      expect(result.success).toBe(false);
      
      const v2Execution = result.nodeExecutions.get('v2');
      const r1Execution = result.nodeExecutions.get('r1');
      
      expect(v2Execution?.status).toBe('skipped');
      expect(r1Execution?.status).toBe('skipped');
    });
  });

  describe('timeout cleanup', () => {
    it('clears the node timeout when the agent settles so Node does not hang', async () => {
      const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
      const executionOrder: string[] = [];
      const successes = new Map([['b1', true]]);
      const model = new FakeDagRuntime('fake-runtime', successes, executionOrder);
      const roleRuntimes = new Map([
        ['builder', model],
        ['verifier', model],
        ['reviewer', model],
      ]);
      const node = createNode('b1', 'builder', ['src/a.ts']);
      node.budget = { maxAttempts: 1, timeoutMs: 300_000 };

      const executor = new DagExecutor({
        repoPath: testDir,
        boardPath,
        roleRuntimes,
      });

      const result = await executor.execute({
        nodes: [node],
        edges: [],
        maxParallelism: 1,
        totalBudgetCap: 1,
      });

      expect(result.success).toBe(true);
      expect(clearSpy).toHaveBeenCalled();
      clearSpy.mockRestore();
    });
  });

  describe('node_failed console logging', () => {
    it('emits node_failed to console.error in addition to the board', async () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const executionOrder: string[] = [];
      const successes = new Map([['b1', false]]);
      const model = new FakeDagRuntime('fake-runtime', successes, executionOrder);
      const roleRuntimes = new Map([
        ['builder', model],
        ['verifier', model],
        ['reviewer', model],
      ]);

      const executor = new DagExecutor({
        repoPath: testDir,
        boardPath,
        roleRuntimes,
      });

      const result = await executor.execute({
        nodes: [createNode('b1', 'builder', ['src/a.ts'])],
        edges: [],
        maxParallelism: 1,
        totalBudgetCap: 1,
      });

      expect(result.success).toBe(false);
      expect(errSpy).toHaveBeenCalled();
      const logged = errSpy.mock.calls.map(call => String(call[0])).join('\n');
      expect(logged).toContain('node_failed');
      expect(logged).toContain('b1');
      errSpy.mockRestore();
    });
  });

  describe('eventSink and transcriptStore', () => {
    it('dual-writes board events to EventSink and node results to TranscriptStore', async () => {
      const sinkEvents: BoardEvent[] = [];
      const eventSink: EventSink = {
        append(event): Promise<void> {
          sinkEvents.push(event);
          return Promise.resolve();
        },
        read(): Promise<BoardEvent[]> {
          return Promise.resolve(sinkEvents);
        },
      };
      const results = new Map<string, unknown>();
      const transcriptStore: TranscriptStore = {
        putChunk(_chunk: StreamChunk): Promise<void> {
          return Promise.resolve();
        },
        getChunks(): Promise<StreamChunk[]> {
          return Promise.resolve([]);
        },
        putResult(runId, nodeId, result): Promise<void> {
          results.set(`${runId}/${nodeId}`, result);
          return Promise.resolve();
        },
        getResult(runId, nodeId): Promise<unknown> {
          return Promise.resolve(results.get(`${runId}/${nodeId}`) ?? null);
        },
      };

      const executionOrder: string[] = [];
      const successes = new Map([['b1', true]]);
      const model = new FakeDagRuntime('fake-runtime', successes, executionOrder);
      const roleRuntimes = new Map([
        ['builder', model],
        ['verifier', model],
        ['reviewer', model],
      ]);

      const executor = new DagExecutor({
        repoPath: testDir,
        boardPath,
        roleRuntimes,
        runId: 'run-persist',
        eventSink,
        transcriptStore,
      });

      const result = await executor.execute({
        nodes: [createNode('b1', 'builder', ['src/a.ts'])],
        edges: [],
        maxParallelism: 1,
        totalBudgetCap: 1,
      });

      expect(result.success).toBe(true);
      expect(sinkEvents.map(e => e.kind)).toEqual(['dag_start', 'node_start', 'node_complete', 'dag_complete']);
      expect(sinkEvents.every(e => e.runId === 'run-persist')).toBe(true);
      expect(results.get('run-persist/b1')).toMatchObject({ status: 'success' });
    });
  });

  describe('event logging', () => {
    it('should log dag_start and dag_complete events', async () => {
      const executionOrder: string[] = [];
      const successes = new Map([
        ['b1', true],
        ['v1', true],
        ['r1', true],
      ]);
      const model = new FakeDagRuntime("fake-runtime", successes, executionOrder);
      const roleRuntimes = new Map([
        ['builder', model],
        ['verifier', model],
        ['reviewer', model],
      ]);

      const dag: DagSpec = {
        nodes: [
          createNode('b1', 'builder', ['src/a.ts']),
          createNode('v1', 'verifier', ['src/a.ts']),
          createNode('r1', 'reviewer', ['src/']),
        ],
        edges: [
          { from: 'b1', to: 'v1' },
          { from: 'v1', to: 'r1' },
        ],
        maxParallelism: 4,
        totalBudgetCap: 10,
      };

      const executor = new DagExecutor({
        repoPath: testDir,
        boardPath,
        roleRuntimes,
      });

      await executor.execute(dag);

      const boardContent = await fs.readFile(boardPath, 'utf-8');
      const events = boardContent.trim().split('\n').map(line => JSON.parse(line) as { type: string });

      expect(events[0]).toMatchObject({ type: 'dag_start' });
      expect(events[events.length - 1]).toMatchObject({ type: 'dag_complete' });
    });

    it('should log node_start and node_complete for each node', async () => {
      const executionOrder: string[] = [];
      const successes = new Map([
        ['b1', true],
        ['v1', true],
        ['r1', true],
      ]);
      const model = new FakeDagRuntime("fake-runtime", successes, executionOrder);
      const roleRuntimes = new Map([
        ['builder', model],
        ['verifier', model],
        ['reviewer', model],
      ]);

      const dag: DagSpec = {
        nodes: [
          createNode('b1', 'builder', ['src/a.ts']),
          createNode('v1', 'verifier', ['src/a.ts']),
          createNode('r1', 'reviewer', ['src/']),
        ],
        edges: [
          { from: 'b1', to: 'v1' },
          { from: 'v1', to: 'r1' },
        ],
        maxParallelism: 4,
        totalBudgetCap: 10,
      };

      const executor = new DagExecutor({
        repoPath: testDir,
        boardPath,
        roleRuntimes,
      });

      await executor.execute(dag);

      const boardContent = await fs.readFile(boardPath, 'utf-8');
      const events = boardContent.trim().split('\n').map(line => JSON.parse(line) as { type: string });

      const nodeStarts = events.filter(e => e.type === 'node_start');
      const nodeCompletes = events.filter(e => e.type === 'node_complete');

      expect(nodeStarts).toHaveLength(3);
      expect(nodeCompletes).toHaveLength(3);
    });
  });
});
