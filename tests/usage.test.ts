import { describe, it, expect } from 'vitest';
import { BudgetGuard, estimateCost } from '../packages/sdk/src/usage.js';
import type { UsageRecord } from '../packages/sdk/src/usage.js';

describe('Usage Tracking', () => {
  describe('estimateCost', () => {
    it('should estimate cost for Qwen model', () => {
      const cost = estimateCost('Qwen/Qwen4-35B-A3B', 1000, 500, 0);
      
      // Pinned primeintellect fp8: input $0.06/1M, output $0.36/1M
      // Input: 1000 * 0.06 / 1M = 0.00006
      // Output: 500 * 0.36 / 1M = 0.00018
      // Total: 0.00024
      expect(cost).toBeCloseTo(0.00024, 8);
    });

    it('should estimate cost with cached tokens', () => {
      const cost = estimateCost('Qwen/Qwen4-35B-A3B', 1000, 500, 600);
      
      // Uncached input: 400 * 0.06 / 1M = 0.000024
      // Cached: 600 * 0.003 / 1M = 0.0000018
      // Output: 500 * 0.36 / 1M = 0.00018
      // Total: 0.0002058
      expect(cost).toBeCloseTo(0.0002058, 8);
    });

    it('should estimate cost for Claude Opus', () => {
      const cost = estimateCost('claude-opus-5-5', 1000, 500, 0);
      
      // Input: 1000 tokens * $15/1M = $0.015
      // Output: 500 tokens * $75/1M = $0.0375
      // Total: $0.0525
      expect(cost).toBeCloseTo(0.0525, 6);
    });

    it('should use default pricing for unknown models', () => {
      const cost = estimateCost('unknown-model', 1000, 500, 0);
      
      // Input: 1000 tokens * $1/1M = $0.001
      // Output: 500 tokens * $2/1M = $0.001
      // Total: $0.002
      expect(cost).toBeCloseTo(0.002, 6);
    });
  });

  describe('BudgetGuard', () => {
    it('should track spending and check budget', () => {
      const guard = new BudgetGuard(1.0); // $1 budget

      const record1: UsageRecord = {
        timestamp: Date.now(),
        role: 'builder',
        model: 'Qwen/Qwen4-35B-A3B',
        provider: 'huggingface',
        promptTokens: 1000,
        completionTokens: 500,
        cachedTokens: 0,
        totalTokens: 1500,
        estimatedCost: 0.0006,
        cacheHit: false,
      };

      guard.record(record1);

      expect(guard.getCurrentSpend()).toBeCloseTo(0.0006, 6);
      expect(guard.getRemainingBudget()).toBeCloseTo(0.9994, 4);
      expect(guard.isOverBudget()).toBe(false);
    });

    it('should detect budget exceeded', () => {
      const guard = new BudgetGuard(0.001); // $0.001 budget

      const record: UsageRecord = {
        timestamp: Date.now(),
        role: 'coordinator',
        model: 'claude-opus-5-5',
        provider: 'anthropic',
        promptTokens: 1000,
        completionTokens: 500,
        cachedTokens: 0,
        totalTokens: 1500,
        estimatedCost: 0.0525,
        cacheHit: false,
      };

      guard.record(record);

      expect(guard.isOverBudget()).toBe(true);
      expect(guard.wouldExceed(0.0001)).toBe(true);
    });

    it('should track multiple records and generate summary', () => {
      const guard = new BudgetGuard(10.0);

      const records: UsageRecord[] = [
        {
          timestamp: Date.now(),
          role: 'builder',
          model: 'Qwen/Qwen4-35B-A3B',
          provider: 'huggingface',
          promptTokens: 1000,
          completionTokens: 500,
          cachedTokens: 0,
          totalTokens: 1500,
          estimatedCost: 0.0006,
          cacheHit: false,
        },
        {
          timestamp: Date.now(),
          role: 'builder',
          model: 'Qwen/Qwen4-35B-A3B',
          provider: 'huggingface',
          promptTokens: 2000,
          completionTokens: 1000,
          cachedTokens: 1000,
          totalTokens: 3000,
          estimatedCost: 0.0008,
          cacheHit: true,
        },
        {
          timestamp: Date.now(),
          role: 'reviewer',
          model: 'deepseek-ai/DeepSeek-V4.1-Flash-1017',
          provider: 'huggingface',
          promptTokens: 500,
          completionTokens: 200,
          cachedTokens: 0,
          totalTokens: 700,
          estimatedCost: 0.0002,
          cacheHit: false,
        },
      ];

      for (const record of records) {
        guard.record(record);
      }

      const summary = guard.getSummary();

      expect(summary.totalCalls).toBe(3);
      expect(summary.totalTokens).toBe(5200);
      expect(summary.totalCost).toBeCloseTo(0.0016, 6);
      expect(summary.remainingBudget).toBeCloseTo(9.9984, 4);

      expect(summary.byModel['Qwen/Qwen4-35B-A3B']).toBeDefined();
      expect(summary.byModel['Qwen/Qwen4-35B-A3B']!.calls).toBe(2);
      
      expect(summary.byModel['deepseek-ai/DeepSeek-V4.1-Flash-1017']).toBeDefined();
      expect(summary.byModel['deepseek-ai/DeepSeek-V4.1-Flash-1017']!.calls).toBe(1);
    });

    it('should check if potential cost would exceed budget', () => {
      const guard = new BudgetGuard(0.01);

      const record: UsageRecord = {
        timestamp: Date.now(),
        role: 'builder',
        model: 'Qwen/Qwen4-35B-A3B',
        provider: 'huggingface',
        promptTokens: 1000,
        completionTokens: 500,
        cachedTokens: 0,
        totalTokens: 1500,
        estimatedCost: 0.005,
        cacheHit: false,
      };

      guard.record(record);

      // Adding another $0.005 would put us at exactly $0.01
      expect(guard.wouldExceed(0.005)).toBe(false);
      
      // Adding $0.006 would put us over
      expect(guard.wouldExceed(0.006)).toBe(true);
    });
  });
});
