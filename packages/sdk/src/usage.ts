/**
 * Usage tracking and cost accounting with budget guard
 */

export interface UsageRecord {
  timestamp: number;
  role: string;
  model: string;
  provider: string;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  totalTokens: number;
  estimatedCost: number;
  cacheHit: boolean;
}

/**
 * Pricing information per model/provider (USD per 1M tokens)
 */
interface ModelPricing {
  inputPer1M: number;
  outputPer1M: number;
  cachedInputPer1M: number;
}

/**
 * Rough pricing estimates (as of Dec 2026)
 * These are approximations - actual pricing varies by provider and time
 */
const MODEL_PRICING: Record<string, ModelPricing> = {
  // HuggingFace Router + Together (open weights)
  'Qwen/Qwen4-35B-A3B': {
    inputPer1M: 0.4,
    outputPer1M: 0.4,
    cachedInputPer1M: 0.1,
  },
  'deepseek-ai/DeepSeek-V4.1-Flash-1017': {
    inputPer1M: 0.2,
    outputPer1M: 0.2,
    cachedInputPer1M: 0.05,
  },
  // Claude Opus 5.5 (Anthropic API)
  'claude-opus-5-5': {
    inputPer1M: 15.0,
    outputPer1M: 75.0,
    cachedInputPer1M: 1.5,
  },
  // Default fallback
  'default': {
    inputPer1M: 1.0,
    outputPer1M: 2.0,
    cachedInputPer1M: 0.1,
  },
};

/**
 * Estimate cost for a usage record
 */
export function estimateCost(
  model: string,
  promptTokens: number,
  completionTokens: number,
  cachedTokens: number
): number {
  const pricing = MODEL_PRICING[model] ?? MODEL_PRICING['default']!;
  
  const uncachedPromptTokens = promptTokens - cachedTokens;
  const inputCost = (uncachedPromptTokens / 1_000_000) * pricing.inputPer1M;
  const cachedCost = (cachedTokens / 1_000_000) * pricing.cachedInputPer1M;
  const outputCost = (completionTokens / 1_000_000) * pricing.outputPer1M;
  
  return inputCost + cachedCost + outputCost;
}

/**
 * Budget guard - tracks spending and enforces limits
 */
export class BudgetGuard {
  private maxBudgetUSD: number;
  private currentSpendUSD: number = 0;
  private records: UsageRecord[] = [];

  constructor(maxBudgetUSD: number) {
    this.maxBudgetUSD = maxBudgetUSD;
  }

  /**
   * Record a new usage event and update spending
   */
  record(record: UsageRecord): void {
    this.records.push(record);
    this.currentSpendUSD += record.estimatedCost;
  }

  /**
   * Check if a potential cost would exceed the budget
   */
  wouldExceed(estimatedCost: number): boolean {
    return this.currentSpendUSD + estimatedCost > this.maxBudgetUSD;
  }

  /**
   * Check if we're currently over budget
   */
  isOverBudget(): boolean {
    return this.currentSpendUSD >= this.maxBudgetUSD;
  }

  /**
   * Get current spending
   */
  getCurrentSpend(): number {
    return this.currentSpendUSD;
  }

  /**
   * Get remaining budget
   */
  getRemainingBudget(): number {
    return Math.max(0, this.maxBudgetUSD - this.currentSpendUSD);
  }

  /**
   * Get all usage records
   */
  getRecords(): readonly UsageRecord[] {
    return this.records;
  }

  /**
   * Get summary statistics
   */
  getSummary(): {
    totalCalls: number;
    totalTokens: number;
    totalCost: number;
    remainingBudget: number;
    byModel: Record<string, { calls: number; tokens: number; cost: number }>;
  } {
    const byModel: Record<string, { calls: number; tokens: number; cost: number }> = {};
    
    for (const record of this.records) {
      if (!byModel[record.model]) {
        byModel[record.model] = { calls: 0, tokens: 0, cost: 0 };
      }
      const stats = byModel[record.model]!;
      stats.calls++;
      stats.tokens += record.totalTokens;
      stats.cost += record.estimatedCost;
    }

    return {
      totalCalls: this.records.length,
      totalTokens: this.records.reduce((sum, r) => sum + r.totalTokens, 0),
      totalCost: this.currentSpendUSD,
      remainingBudget: this.getRemainingBudget(),
      byModel,
    };
  }
}

export class BudgetExceededError extends Error {
  constructor(current: number, max: number) {
    super(`Budget exceeded: $${current.toFixed(4)} / $${max.toFixed(2)}`);
    this.name = 'BudgetExceededError';
  }
}
