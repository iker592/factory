import { describe, it, expect } from 'vitest';
import { DagValidator } from '../packages/sdk/src/dag-validator.js';
import type { DagSpec, DagNode } from '../packages/sdk/src/dag-types.js';

function createNode(id: string, role: 'builder' | 'verifier' | 'reviewer', fileScope: string[]): DagNode {
  return {
    id,
    role,
    task: `Task for ${id}`,
    fileScope,
    inputs: [],
    budget: { maxAttempts: 3, timeoutMs: 300000 },
  };
}

describe('DagValidator', () => {
  const validator = new DagValidator(8, 20);

  describe('valid DAGs', () => {
    it('should accept simple builder->verifier->reviewer chain', () => {
      const dag: DagSpec = {
        nodes: [
          createNode('b1', 'builder', ['src/a.ts']),
          createNode('v1', 'verifier', ['src/a.ts']),
          createNode('r1', 'reviewer', ['src/a.ts']),
        ],
        edges: [
          { from: 'b1', to: 'v1' },
          { from: 'v1', to: 'r1' },
        ],
        maxParallelism: 4,
        totalBudgetCap: 10,
      };

      const result = validator.validate(dag);
      expect(result.valid).toBe(true);
      expect(result.errors).toHaveLength(0);
    });

    it('should accept parallel builders with non-overlapping file scopes', () => {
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
        totalBudgetCap: 20,
      };

      const result = validator.validate(dag);
      expect(result.valid).toBe(true);
      expect(result.errors).toHaveLength(0);
    });

    it('should accept sequential builders with same file scope', () => {
      const dag: DagSpec = {
        nodes: [
          createNode('b1', 'builder', ['src/a.ts']),
          createNode('v1', 'verifier', ['src/a.ts']),
          createNode('b2', 'builder', ['src/a.ts']),
          createNode('v2', 'verifier', ['src/a.ts']),
          createNode('r1', 'reviewer', ['src/']),
        ],
        edges: [
          { from: 'b1', to: 'v1' },
          { from: 'v1', to: 'b2' },
          { from: 'b2', to: 'v2' },
          { from: 'v2', to: 'r1' },
        ],
        maxParallelism: 4,
        totalBudgetCap: 20,
      };

      const result = validator.validate(dag);
      expect(result.valid).toBe(true);
      expect(result.errors).toHaveLength(0);
    });
  });

  describe('cycle detection', () => {
    it('should reject DAG with cycle', () => {
      const dag: DagSpec = {
        nodes: [
          createNode('b1', 'builder', ['src/a.ts']),
          createNode('v1', 'verifier', ['src/a.ts']),
          createNode('r1', 'reviewer', ['src/']),
        ],
        edges: [
          { from: 'b1', to: 'v1' },
          { from: 'v1', to: 'r1' },
          { from: 'r1', to: 'b1' },
        ],
        maxParallelism: 4,
        totalBudgetCap: 10,
      };

      const result = validator.validate(dag);
      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(
        expect.objectContaining({ code: 'CYCLE_DETECTED' })
      );
    });

    it('should reject self-loop', () => {
      const dag: DagSpec = {
        nodes: [
          createNode('b1', 'builder', ['src/a.ts']),
          createNode('v1', 'verifier', ['src/a.ts']),
          createNode('r1', 'reviewer', ['src/']),
        ],
        edges: [
          { from: 'b1', to: 'v1' },
          { from: 'v1', to: 'v1' },
          { from: 'v1', to: 'r1' },
        ],
        maxParallelism: 4,
        totalBudgetCap: 10,
      };

      const result = validator.validate(dag);
      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(
        expect.objectContaining({ code: 'CYCLE_DETECTED' })
      );
    });
  });

  describe('builder-verifier validation', () => {
    it('should reject builder without downstream verifier', () => {
      const dag: DagSpec = {
        nodes: [
          createNode('b1', 'builder', ['src/a.ts']),
          createNode('r1', 'reviewer', ['src/']),
        ],
        edges: [
          { from: 'b1', to: 'r1' },
        ],
        maxParallelism: 4,
        totalBudgetCap: 10,
      };

      const result = validator.validate(dag);
      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(
        expect.objectContaining({
          code: 'BUILDER_WITHOUT_VERIFIER',
          nodeId: 'b1',
        })
      );
    });

    it('should accept builder with indirect verifier', () => {
      const dag: DagSpec = {
        nodes: [
          createNode('b1', 'builder', ['src/a.ts']),
          createNode('b2', 'builder', ['src/b.ts']),
          createNode('v1', 'verifier', ['src/']),
          createNode('r1', 'reviewer', ['src/']),
        ],
        edges: [
          { from: 'b1', to: 'b2' },
          { from: 'b2', to: 'v1' },
          { from: 'v1', to: 'r1' },
        ],
        maxParallelism: 4,
        totalBudgetCap: 15,
      };

      const result = validator.validate(dag);
      expect(result.valid).toBe(true);
    });
  });

  describe('reviewer termination validation', () => {
    it('should reject non-reviewer terminal node', () => {
      const dag: DagSpec = {
        nodes: [
          createNode('b1', 'builder', ['src/a.ts']),
          createNode('v1', 'verifier', ['src/a.ts']),
        ],
        edges: [
          { from: 'b1', to: 'v1' },
        ],
        maxParallelism: 4,
        totalBudgetCap: 10,
      };

      const result = validator.validate(dag);
      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(
        expect.objectContaining({
          code: 'NON_REVIEWER_TERMINAL',
          nodeId: 'v1',
        })
      );
    });

    it('should reject path not reaching reviewer', () => {
      const dag: DagSpec = {
        nodes: [
          createNode('b1', 'builder', ['src/a.ts']),
          createNode('v1', 'verifier', ['src/a.ts']),
          createNode('b2', 'builder', ['src/b.ts']),
          createNode('r1', 'reviewer', ['src/']),
        ],
        edges: [
          { from: 'b1', to: 'v1' },
          { from: 'b2', to: 'r1' },
        ],
        maxParallelism: 4,
        totalBudgetCap: 15,
      };

      const result = validator.validate(dag);
      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(
        expect.objectContaining({
          code: 'PATH_WITHOUT_REVIEWER',
        })
      );
    });
  });

  describe('parallelism validation', () => {
    it('should reject parallelism exceeding limit', () => {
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
        maxParallelism: 10,
        totalBudgetCap: 10,
      };

      const result = validator.validate(dag);
      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(
        expect.objectContaining({
          code: 'PARALLELISM_EXCEEDS_LIMIT',
        })
      );
    });

    it('should reject invalid parallelism', () => {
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
        maxParallelism: 0,
        totalBudgetCap: 10,
      };

      const result = validator.validate(dag);
      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(
        expect.objectContaining({
          code: 'INVALID_PARALLELISM',
        })
      );
    });
  });

  describe('budget validation', () => {
    it('should reject budget cap exceeding limit', () => {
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
        totalBudgetCap: 25,
      };

      const result = validator.validate(dag);
      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(
        expect.objectContaining({
          code: 'BUDGET_CAP_EXCEEDS_LIMIT',
        })
      );
    });

    it('should reject sum of attempts exceeding cap', () => {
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
        totalBudgetCap: 5,
      };

      const result = validator.validate(dag);
      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(
        expect.objectContaining({
          code: 'BUDGET_EXCEEDS_CAP',
        })
      );
    });
  });

  describe('file scope validation', () => {
    it('should reject overlapping file scopes in parallel builders', () => {
      const dag: DagSpec = {
        nodes: [
          createNode('b1', 'builder', ['src/a.ts', 'src/shared.ts']),
          createNode('b2', 'builder', ['src/b.ts', 'src/shared.ts']),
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
        totalBudgetCap: 20,
      };

      const result = validator.validate(dag);
      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(
        expect.objectContaining({
          code: 'OVERLAPPING_FILE_SCOPES',
        })
      );
    });

    it('should accept overlapping file scopes in sequential builders', () => {
      const dag: DagSpec = {
        nodes: [
          createNode('b1', 'builder', ['src/a.ts', 'src/shared.ts']),
          createNode('v1', 'verifier', ['src/a.ts']),
          createNode('b2', 'builder', ['src/b.ts', 'src/shared.ts']),
          createNode('v2', 'verifier', ['src/b.ts']),
          createNode('r1', 'reviewer', ['src/']),
        ],
        edges: [
          { from: 'b1', to: 'v1' },
          { from: 'v1', to: 'b2' },
          { from: 'b2', to: 'v2' },
          { from: 'v2', to: 'r1' },
        ],
        maxParallelism: 4,
        totalBudgetCap: 20,
      };

      const result = validator.validate(dag);
      expect(result.valid).toBe(true);
    });
  });

  describe('node validation', () => {
    it('should reject duplicate node IDs', () => {
      const dag: DagSpec = {
        nodes: [
          createNode('b1', 'builder', ['src/a.ts']),
          createNode('b1', 'builder', ['src/b.ts']),
          createNode('v1', 'verifier', ['src/a.ts']),
          createNode('r1', 'reviewer', ['src/']),
        ],
        edges: [
          { from: 'b1', to: 'v1' },
          { from: 'v1', to: 'r1' },
        ],
        maxParallelism: 4,
        totalBudgetCap: 15,
      };

      const result = validator.validate(dag);
      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(
        expect.objectContaining({
          code: 'DUPLICATE_NODE_ID',
        })
      );
    });

    it('should reject empty task', () => {
      const dag: DagSpec = {
        nodes: [
          { ...createNode('b1', 'builder', ['src/a.ts']), task: '' },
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

      const result = validator.validate(dag);
      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(
        expect.objectContaining({
          code: 'EMPTY_TASK',
        })
      );
    });

    it('should reject empty file scope', () => {
      const dag: DagSpec = {
        nodes: [
          createNode('b1', 'builder', []),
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

      const result = validator.validate(dag);
      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(
        expect.objectContaining({
          code: 'EMPTY_FILE_SCOPE',
        })
      );
    });
  });

  describe('edge validation', () => {
    it('should reject edge with non-existent source', () => {
      const dag: DagSpec = {
        nodes: [
          createNode('b1', 'builder', ['src/a.ts']),
          createNode('v1', 'verifier', ['src/a.ts']),
          createNode('r1', 'reviewer', ['src/']),
        ],
        edges: [
          { from: 'nonexistent', to: 'v1' },
          { from: 'v1', to: 'r1' },
        ],
        maxParallelism: 4,
        totalBudgetCap: 10,
      };

      const result = validator.validate(dag);
      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(
        expect.objectContaining({
          code: 'INVALID_EDGE_SOURCE',
        })
      );
    });

    it('should reject edge with non-existent target', () => {
      const dag: DagSpec = {
        nodes: [
          createNode('b1', 'builder', ['src/a.ts']),
          createNode('v1', 'verifier', ['src/a.ts']),
          createNode('r1', 'reviewer', ['src/']),
        ],
        edges: [
          { from: 'b1', to: 'nonexistent' },
          { from: 'v1', to: 'r1' },
        ],
        maxParallelism: 4,
        totalBudgetCap: 10,
      };

      const result = validator.validate(dag);
      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(
        expect.objectContaining({
          code: 'INVALID_EDGE_TARGET',
        })
      );
    });
  });
});
