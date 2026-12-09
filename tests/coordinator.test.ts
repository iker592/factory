import { describe, it, expect, beforeEach } from 'vitest';
import { DagBuilder, createCoordinatorTools } from '../packages/sdk/src/coordinator.js';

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
