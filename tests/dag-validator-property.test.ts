import { describe, it, expect } from 'vitest';
import { DagValidator } from '../packages/sdk/src/dag-validator.js';
import type { DagSpec, DagNode } from '../packages/sdk/src/dag-types.js';

function randomInt(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function randomRole(): 'builder' | 'verifier' | 'reviewer' {
  const roles: ('builder' | 'verifier' | 'reviewer')[] = ['builder', 'verifier', 'reviewer'];
  return roles[randomInt(0, 2)] ?? 'builder';
}

function generateRandomDag(nodeCount: number, edgeDensity: number): DagSpec {
  const nodes: DagNode[] = [];
  
  for (let i = 0; i < nodeCount; i++) {
    nodes.push({
      id: `node${i}`,
      role: randomRole(),
      task: `Task ${i}`,
      fileScope: [`src/file${i}.ts`],
      inputs: [],
      budget: {
        maxAttempts: randomInt(1, 5),
        timeoutMs: randomInt(60000, 600000),
      },
    });
  }

  const edges = [];
  for (let i = 0; i < nodeCount; i++) {
    for (let j = i + 1; j < nodeCount; j++) {
      if (Math.random() < edgeDensity) {
        edges.push({ from: `node${i}`, to: `node${j}` });
      }
    }
  }

  return {
    nodes,
    edges,
    maxParallelism: randomInt(1, 8),
    totalBudgetCap: randomInt(nodeCount * 2, nodeCount * 5),
  };
}

describe('DagValidator Property Tests', () => {
  const validator = new DagValidator(8, 50);

  it('should never crash on random DAGs', () => {
    for (let i = 0; i < 50; i++) {
      const nodeCount = randomInt(1, 10);
      const edgeDensity = Math.random() * 0.5;
      const dag = generateRandomDag(nodeCount, edgeDensity);

      expect(() => validator.validate(dag)).not.toThrow();
    }
  });

  it('should return consistent results on repeated validation', () => {
    for (let i = 0; i < 20; i++) {
      const nodeCount = randomInt(2, 8);
      const edgeDensity = Math.random() * 0.3;
      const dag = generateRandomDag(nodeCount, edgeDensity);

      const result1 = validator.validate(dag);
      const result2 = validator.validate(dag);

      expect(result1.valid).toBe(result2.valid);
      expect(result1.errors.length).toBe(result2.errors.length);
    }
  });

  it('should detect cycles when creating simple cycles', () => {
    const dag: DagSpec = {
      nodes: [
        { id: 'a', role: 'builder', task: 'T', fileScope: ['a.ts'], inputs: [], budget: { maxAttempts: 2, timeoutMs: 10000 } },
        { id: 'b', role: 'verifier', task: 'T', fileScope: ['b.ts'], inputs: [], budget: { maxAttempts: 2, timeoutMs: 10000 } },
        { id: 'c', role: 'reviewer', task: 'T', fileScope: ['c.ts'], inputs: [], budget: { maxAttempts: 2, timeoutMs: 10000 } },
      ],
      edges: [
        { from: 'a', to: 'b' },
        { from: 'b', to: 'c' },
        { from: 'c', to: 'a' },
      ],
      maxParallelism: 4,
      totalBudgetCap: 10,
    };

    const result = validator.validate(dag);
    
    const hasCycleError = result.errors.some(e => e.code === 'CYCLE_DETECTED');
    expect(hasCycleError).toBe(true);
  });

  it('should validate empty DAG', () => {
    const dag: DagSpec = {
      nodes: [],
      edges: [],
      maxParallelism: 4,
      totalBudgetCap: 10,
    };

    const result = validator.validate(dag);
    expect(result.valid).toBe(true);
  });

  it('should validate single node DAG', () => {
    const dag: DagSpec = {
      nodes: [{
        id: 'r1',
        role: 'reviewer',
        task: 'Review',
        fileScope: ['src/'],
        inputs: [],
        budget: { maxAttempts: 3, timeoutMs: 300000 },
      }],
      edges: [],
      maxParallelism: 4,
      totalBudgetCap: 10,
    };

    const result = validator.validate(dag);
    expect(result.valid).toBe(true);
  });

  it('should reject DAG with self-loop', () => {
    const dag: DagSpec = {
      nodes: [{
        id: 'b1',
        role: 'builder',
        task: 'Build',
        fileScope: ['src/a.ts'],
        inputs: [],
        budget: { maxAttempts: 3, timeoutMs: 300000 },
      }],
      edges: [{ from: 'b1', to: 'b1' }],
      maxParallelism: 4,
      totalBudgetCap: 10,
    };

    const result = validator.validate(dag);
    expect(result.valid).toBe(false);
    expect(result.errors).toContainEqual(
      expect.objectContaining({ code: 'CYCLE_DETECTED' })
    );
  });

  it('should handle large DAGs efficiently', () => {
    const dag = generateRandomDag(50, 0.1);
    
    const startTime = Date.now();
    const result = validator.validate(dag);
    const duration = Date.now() - startTime;

    expect(duration).toBeLessThan(1000);
    expect(result).toHaveProperty('valid');
    expect(Array.isArray(result.errors)).toBe(true);
  });

  it('should validate all error codes are machine-readable', () => {
    for (let i = 0; i < 30; i++) {
      const nodeCount = randomInt(2, 10);
      const dag = generateRandomDag(nodeCount, Math.random() * 0.5);

      const result = validator.validate(dag);

      for (const error of result.errors) {
        expect(error.code).toMatch(/^[A-Z_]+$/);
        expect(typeof error.message).toBe('string');
        expect(error.message.length).toBeGreaterThan(0);
      }
    }
  });

  it('should maintain acyclic property with valid topological orderings', () => {
    const validDags = [
      {
        nodes: [
          { id: 'a', role: 'builder' as const, task: 'T', fileScope: ['a.ts'], inputs: [], budget: { maxAttempts: 2, timeoutMs: 10000 } },
          { id: 'b', role: 'verifier' as const, task: 'T', fileScope: ['a.ts'], inputs: [], budget: { maxAttempts: 2, timeoutMs: 10000 } },
          { id: 'c', role: 'reviewer' as const, task: 'T', fileScope: ['a.ts'], inputs: [], budget: { maxAttempts: 2, timeoutMs: 10000 } },
        ],
        edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }],
        maxParallelism: 4,
        totalBudgetCap: 10,
      },
      {
        nodes: [
          { id: 'a', role: 'builder' as const, task: 'T', fileScope: ['a.ts'], inputs: [], budget: { maxAttempts: 2, timeoutMs: 10000 } },
          { id: 'b', role: 'builder' as const, task: 'T', fileScope: ['b.ts'], inputs: [], budget: { maxAttempts: 2, timeoutMs: 10000 } },
          { id: 'c', role: 'verifier' as const, task: 'T', fileScope: ['a.ts'], inputs: [], budget: { maxAttempts: 2, timeoutMs: 10000 } },
          { id: 'd', role: 'verifier' as const, task: 'T', fileScope: ['b.ts'], inputs: [], budget: { maxAttempts: 2, timeoutMs: 10000 } },
          { id: 'e', role: 'reviewer' as const, task: 'T', fileScope: ['src/'], inputs: [], budget: { maxAttempts: 2, timeoutMs: 10000 } },
        ],
        edges: [{ from: 'a', to: 'c' }, { from: 'b', to: 'd' }, { from: 'c', to: 'e' }, { from: 'd', to: 'e' }],
        maxParallelism: 4,
        totalBudgetCap: 15,
      },
    ];

    for (const dag of validDags) {
      const result = validator.validate(dag);
      const hasCycle = result.errors.some(e => e.code === 'CYCLE_DETECTED');
      expect(hasCycle).toBe(false);
    }
  });
});
