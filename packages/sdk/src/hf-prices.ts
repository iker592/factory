/**
 * Pinned Hugging Face router prices, USD per 1,000,000 tokens.
 * One table for every model_call cost. Qwen is primeintellect fp8 and
 * DeepSeek is cohere fp8, the routes in the factory cost model.
 * A test asserts this object so a price change has to be deliberate.
 */

export interface TokenCounts {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
}

export interface ModelPrice {
  provider: string;
  precision: string;
  inputPerMillion: number;
  outputPerMillion: number;
  cachedInputPerMillion: number;
}

export interface HfPriceConfig {
  currency: 'USD';
  unit: 'per_million_tokens';
  defaultCapUsd: number;
  defaultNextCall: TokenCounts;
  models: Readonly<Record<string, ModelPrice>>;
}

export const HF_PRICES: HfPriceConfig = {
  currency: 'USD',
  unit: 'per_million_tokens',
  defaultCapUsd: 50,
  defaultNextCall: {
    inputTokens: 20_000,
    outputTokens: 1_500,
    cachedInputTokens: 0,
  },
  models: {
    'Qwen/Qwen4-35B-A3B': {
      provider: 'primeintellect',
      precision: 'fp8',
      inputPerMillion: 0.06,
      outputPerMillion: 0.36,
      cachedInputPerMillion: 0.003,
    },
    'deepseek-ai/DeepSeek-V4.1-Flash-1017': {
      provider: 'cohere',
      precision: 'fp8',
      inputPerMillion: 0.045,
      outputPerMillion: 0.27,
      cachedInputPerMillion: 0.0025,
    },
    'deepseek-ai/DeepSeek-V4.1-Flash-1214': {
      provider: 'together',
      precision: 'fp8',
      inputPerMillion: 0.075,
      outputPerMillion: 0.3,
      cachedInputPerMillion: 0.0015,
    },
  },
};

export const DEFAULT_HF_MONTHLY_CAP_USD = HF_PRICES.defaultCapUsd;
