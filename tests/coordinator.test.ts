import { describe, it, expect, beforeEach } from 'vitest';
import { DagBuilder, createCoordinatorTools, Coordinator } from '../packages/sdk/src/coordinator.js';
import { ClaudeUsageLimitError } from '../packages/sdk/src/claude-runtime.js';
import type { Runtime, CompletionRequest, CompletionResponse, StreamEvent } from '../packages/sdk/src/runtime.js';

describe('DagBuilder and Coordinator Tools', () => {
  let builder: DagBuilder;

  beforeEach(() => {
    builder = new DagBuilder();
  });

  describe('DagBuilder', () => {
    it('should spawn agent with all parameters', () => {
      builder.spawnAgent({
        id: 'b1',
        role: 'builder',
        task: 'Implement feature',
        fileScope: ['src/feature.ts'],
        inputs: ['input1'],
        maxAttempts: 5,
        timeoutMs: 60000,
      });

      const dag = builder.build();

      expect(dag.nodes).toHaveLength(1);
      expect(dag.nodes[0]).toMatchObject({
        id: 'b1',
        role: 'builder',
        task: 'Implement feature',
        fileScope: ['src/feature.ts'],
        inputs: ['input1'],
        budget: {
          maxAttempts: 5,
          timeoutMs: 60000,
        },
      });
    });

    it('should use default budget values when not specified', () => {
      builder.spawnAgent({
        id: 'b1',
        role: 'builder',
        task: 'Task',
        fileScope: ['file.ts'],
      });

      const dag = builder.build();

      expect(dag.nodes[0]?.budget).toEqual({
        maxAttempts: 3,
        timeoutMs: 300000,
      });
    });

    it('should throw when spawning duplicate node ID', () => {
      builder.spawnAgent({
        id: 'b1',
        role: 'builder',
        task: 'Task',
        fileScope: ['file.ts'],
      });

      expect(() => {
        builder.spawnAgent({
          id: 'b1',
          role: 'verifier',
          task: 'Another task',
          fileScope: ['file2.ts'],
        });
      }).toThrow('Node b1 already exists');
    });

    it('should add edge between existing nodes', () => {
      builder.spawnAgent({
        id: 'b1',
        role: 'builder',
        task: 'Task',
        fileScope: ['file.ts'],
      });
      builder.spawnAgent({
        id: 'v1',
        role: 'verifier',
        task: 'Task',
        fileScope: ['file.ts'],
      });

      builder.addEdge({ from: 'b1', to: 'v1' });

      const dag = builder.build();

      expect(dag.edges).toHaveLength(1);
      expect(dag.edges[0]).toEqual({ from: 'b1', to: 'v1' });
    });

    it('should throw when adding edge with non-existent source', () => {
      builder.spawnAgent({
        id: 'v1',
        role: 'verifier',
        task: 'Task',
        fileScope: ['file.ts'],
      });

      expect(() => {
        builder.addEdge({ from: 'nonexistent', to: 'v1' });
      }).toThrow('Source node nonexistent does not exist');
    });

    it('should throw when adding edge with non-existent target', () => {
      builder.spawnAgent({
        id: 'b1',
        role: 'builder',
        task: 'Task',
        fileScope: ['file.ts'],
      });

      expect(() => {
        builder.addEdge({ from: 'b1', to: 'nonexistent' });
      }).toThrow('Target node nonexistent does not exist');
    });

    it('should set max parallelism', () => {
      builder.setMaxParallelism(8);
      const dag = builder.build();
      expect(dag.maxParallelism).toBe(8);
    });

    it('should throw when setting invalid parallelism', () => {
      expect(() => builder.setMaxParallelism(0)).toThrow('Max parallelism must be at least 1');
      expect(() => builder.setMaxParallelism(-1)).toThrow('Max parallelism must be at least 1');
    });

    it('should set total budget cap', () => {
      builder.setTotalBudgetCap(20);
      const dag = builder.build();
      expect(dag.totalBudgetCap).toBe(20);
    });

    it('should throw when setting invalid budget cap', () => {
      expect(() => builder.setTotalBudgetCap(0)).toThrow('Total budget cap must be at least 1');
      expect(() => builder.setTotalBudgetCap(-1)).toThrow('Total budget cap must be at least 1');
    });

    it('should build DAG with defaults', () => {
      const dag = builder.build();

      expect(dag.nodes).toEqual([]);
      expect(dag.edges).toEqual([]);
      expect(dag.maxParallelism).toBe(4);
      expect(dag.totalBudgetCap).toBe(10);
    });

    it('should reset builder state', () => {
      builder.spawnAgent({
        id: 'b1',
        role: 'builder',
        task: 'Task',
        fileScope: ['file.ts'],
      });
      builder.setMaxParallelism(8);
      builder.setTotalBudgetCap(20);

      builder.reset();

      const dag = builder.build();

      expect(dag.nodes).toEqual([]);
      expect(dag.edges).toEqual([]);
      expect(dag.maxParallelism).toBe(4);
      expect(dag.totalBudgetCap).toBe(10);
    });
  });

  describe('Coordinator Tools', () => {
    it('should create spawn_agent tool', () => {
      const tools = createCoordinatorTools(builder);
      const spawnTool = tools.find(t => t.name === 'spawn_agent');

      expect(spawnTool).toBeDefined();
      
      spawnTool?.handler({
        id: 'b1',
        role: 'builder',
        task: 'Task',
        fileScope: ['file.ts'],
      });

      const dag = builder.build();
      expect(dag.nodes).toHaveLength(1);
      expect(dag.nodes[0]?.id).toBe('b1');
    });

    it('should create add_edge tool', () => {
      const tools = createCoordinatorTools(builder);
      const addEdgeTool = tools.find(t => t.name === 'add_edge');

      expect(addEdgeTool).toBeDefined();

      builder.spawnAgent({ id: 'b1', role: 'builder', task: 'T', fileScope: ['a.ts'] });
      builder.spawnAgent({ id: 'v1', role: 'verifier', task: 'T', fileScope: ['a.ts'] });
      
      addEdgeTool?.handler({ from: 'b1', to: 'v1' });

      const dag = builder.build();
      expect(dag.edges).toHaveLength(1);
    });

    it('should create set_max_parallelism tool', () => {
      const tools = createCoordinatorTools(builder);
      const parallelismTool = tools.find(t => t.name === 'set_max_parallelism');

      expect(parallelismTool).toBeDefined();
      
      parallelismTool?.handler({ parallelism: 6 });

      const dag = builder.build();
      expect(dag.maxParallelism).toBe(6);
    });

    it('should create set_budget_cap tool', () => {
      const tools = createCoordinatorTools(builder);
      const budgetTool = tools.find(t => t.name === 'set_budget_cap');

      expect(budgetTool).toBeDefined();
      
      budgetTool?.handler({ cap: 15 });

      const dag = builder.build();
      expect(dag.totalBudgetCap).toBe(15);
    });

    it('should handle tool arguments correctly', () => {
      const tools = createCoordinatorTools(builder);
      const spawnTool = tools.find(t => t.name === 'spawn_agent');

      spawnTool?.handler({
        id: 'b1',
        role: 'builder',
        task: 'Complex task',
        fileScope: ['src/a.ts', 'src/b.ts'],
        inputs: ['input1', 'input2'],
        maxAttempts: 5,
        timeoutMs: 120000,
      });

      const dag = builder.build();
      const node = dag.nodes[0];

      expect(node).toMatchObject({
        id: 'b1',
        role: 'builder',
        task: 'Complex task',
        fileScope: ['src/a.ts', 'src/b.ts'],
        inputs: ['input1', 'input2'],
        budget: {
          maxAttempts: 5,
          timeoutMs: 120000,
        },
      });
    });
  });
});

// Mock runtimes for Coordinator testing
class MockRuntime implements Runtime {
  constructor(
    private name: string,
    private shouldFail: boolean = false
  ) {}

  async complete(_request: CompletionRequest): Promise<CompletionResponse> {
    await Promise.resolve(); // Satisfy eslint require-await
    
    if (this.shouldFail) {
      throw new ClaudeUsageLimitError('Usage limit exceeded for testing');
    }

    return {
      content: `Response from ${this.name}`,
      usage: {
        promptTokens: 10,
        completionTokens: 5,
        cachedTokens: 0,
        totalTokens: 15,
      },
    };
  }

  async streamComplete(
    _request: CompletionRequest,
    onEvent: (event: StreamEvent) => void
  ): Promise<CompletionResponse> {
    await Promise.resolve(); // Satisfy eslint require-await
    
    if (this.shouldFail) {
      throw new ClaudeUsageLimitError('Usage limit exceeded for testing');
    }

    // Emit some events
    onEvent({
      type: 'token',
      timestamp: Date.now(),
      data: { token: 'test', index: 0 },
    });

    onEvent({
      type: 'usage',
      timestamp: Date.now(),
      data: {
        promptTokens: 10,
        completionTokens: 5,
        cachedTokens: 0,
        totalTokens: 15,
      },
    });

    return {
      content: `Stream response from ${this.name}`,
      usage: {
        promptTokens: 10,
        completionTokens: 5,
        cachedTokens: 0,
        totalTokens: 15,
      },
    };
  }

  getName(): string {
    return this.name;
  }

  getModel(): string {
    return `${this.name}-model`;
  }
}

describe('Coordinator Runtime Fallback', () => {
  describe('complete', () => {
    it('should use primary runtime when available', async () => {
      const primary = new MockRuntime('primary');
      const fallback = new MockRuntime('fallback');
      const coordinator = new Coordinator(primary, fallback);

      const request: CompletionRequest = {
        messages: [{ role: 'user', content: 'test' }],
      };

      const result = await coordinator.complete(request);

      expect(result.usedRuntime).toBe('primary');
      expect(result.response.content).toContain('primary');
    });

    it('should fallback to secondary when primary hits usage limit', async () => {
      const primary = new MockRuntime('primary', true); // Will throw usage limit error
      const fallback = new MockRuntime('fallback');
      const coordinator = new Coordinator(primary, fallback);

      const request: CompletionRequest = {
        messages: [{ role: 'user', content: 'test' }],
      };

      const result = await coordinator.complete(request);

      expect(result.usedRuntime).toBe('fallback');
      expect(result.response.content).toContain('fallback');
    });

    it('should stay on fallback after switching', async () => {
      const primary = new MockRuntime('primary', true);
      const fallback = new MockRuntime('fallback');
      const coordinator = new Coordinator(primary, fallback);

      const request: CompletionRequest = {
        messages: [{ role: 'user', content: 'test' }],
      };

      // First request triggers switch
      const result1 = await coordinator.complete(request);
      expect(result1.usedRuntime).toBe('fallback');

      // Second request should still use fallback
      const result2 = await coordinator.complete(request);
      expect(result2.usedRuntime).toBe('fallback');
    });

    it('should report current runtime correctly', async () => {
      const primary = new MockRuntime('primary', true);
      const fallback = new MockRuntime('fallback');
      const coordinator = new Coordinator(primary, fallback);

      expect(coordinator.getCurrentRuntime()).toBe('primary');

      const request: CompletionRequest = {
        messages: [{ role: 'user', content: 'test' }],
      };

      await coordinator.complete(request);

      expect(coordinator.getCurrentRuntime()).toBe('fallback');
    });
  });

  describe('streamComplete', () => {
    it('should stream from primary runtime when available', async () => {
      const primary = new MockRuntime('primary');
      const fallback = new MockRuntime('fallback');
      const coordinator = new Coordinator(primary, fallback);

      const request: CompletionRequest = {
        messages: [{ role: 'user', content: 'test' }],
      };

      const events: StreamEvent[] = [];
      const result = await coordinator.streamComplete(request, (event) => {
        events.push(event);
      });

      expect(result.usedRuntime).toBe('primary');
      expect(result.response.content).toContain('primary');
      expect(events.length).toBeGreaterThan(0);
    });

    it('should emit error event and fallback when primary hits usage limit', async () => {
      const primary = new MockRuntime('primary', true);
      const fallback = new MockRuntime('fallback');
      const coordinator = new Coordinator(primary, fallback);

      const request: CompletionRequest = {
        messages: [{ role: 'user', content: 'test' }],
      };

      const events: StreamEvent[] = [];
      const result = await coordinator.streamComplete(request, (event) => {
        events.push(event);
      });

      expect(result.usedRuntime).toBe('fallback');
      expect(result.response.content).toContain('fallback');
      
      // Should have emitted an error event about the fallback
      const errorEvents = events.filter(e => e.type === 'error');
      expect(errorEvents.length).toBeGreaterThan(0);
      
      const fallbackError = errorEvents.find(e => 
        'code' in (e.data as object) && 
        (e.data as { code: string }).code === 'COORDINATOR_FALLBACK'
      );
      expect(fallbackError).toBeDefined();
    });

    it('should stream successfully from fallback after switch', async () => {
      const primary = new MockRuntime('primary', true);
      const fallback = new MockRuntime('fallback');
      const coordinator = new Coordinator(primary, fallback);

      const request: CompletionRequest = {
        messages: [{ role: 'user', content: 'test' }],
      };

      // First request switches to fallback
      await coordinator.streamComplete(request, () => {});

      // Second request should stream from fallback
      const events: StreamEvent[] = [];
      const result = await coordinator.streamComplete(request, (event) => {
        events.push(event);
      });

      expect(result.usedRuntime).toBe('fallback');
      
      // Should have token and usage events from fallback
      expect(events.some(e => e.type === 'token')).toBe(true);
      expect(events.some(e => e.type === 'usage')).toBe(true);
    });
  });

  describe('manual control', () => {
    it('should allow manual switch to fallback', () => {
      const primary = new MockRuntime('primary');
      const fallback = new MockRuntime('fallback');
      const coordinator = new Coordinator(primary, fallback);

      expect(coordinator.getCurrentRuntime()).toBe('primary');
      
      coordinator.switchToFallback();
      
      expect(coordinator.getCurrentRuntime()).toBe('fallback');
    });

    it('should use fallback after manual switch', async () => {
      const primary = new MockRuntime('primary');
      const fallback = new MockRuntime('fallback');
      const coordinator = new Coordinator(primary, fallback);

      coordinator.switchToFallback();

      const request: CompletionRequest = {
        messages: [{ role: 'user', content: 'test' }],
      };

      const result = await coordinator.complete(request);
      
      expect(result.usedRuntime).toBe('fallback');
      expect(result.response.content).toContain('fallback');
    });
  });

  describe('error handling', () => {
    it('should propagate non-usage-limit errors', async () => {
      const failingRuntime: Runtime = {
        async complete() {
          await Promise.resolve(); // Satisfy eslint require-await
          throw new Error('Some other error');
        },
        async streamComplete() {
          await Promise.resolve(); // Satisfy eslint require-await
          throw new Error('Some other error');
        },
        getName() {
          return 'failing';
        },
        getModel() {
          return 'failing-model';
        },
      };

      const fallback = new MockRuntime('fallback');
      const coordinator = new Coordinator(failingRuntime, fallback);

      const request: CompletionRequest = {
        messages: [{ role: 'user', content: 'test' }],
      };

      await expect(coordinator.complete(request)).rejects.toThrow('Some other error');
    });
  });
});
