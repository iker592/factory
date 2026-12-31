import { describe, expect, it } from 'vitest';
import { HF_PRICES } from '../packages/sdk/src/hf-prices.js';
import { priceModelCall } from '../packages/sdk/src/hf-spend.js';

/**
 * Pins the HF router rates. Change this only when the priced route changes.
 * Qwen is primeintellect fp8. DeepSeek is cohere fp8.
 */
describe('pinned HF prices', () => {
  it('pins the price table', () => {
    expect(HF_PRICES).toEqual({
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
    });
  });

  it('prices the default next call from that table', () => {
    const tokens = HF_PRICES.defaultNextCall;
    // Qwen: 20000 * 0.06 / 1e6 + 1500 * 0.36 / 1e6 = 0.00174
    expect(priceModelCall('Qwen/Qwen4-35B-A3B', tokens)).toBeCloseTo(0.00174, 10);
    // DeepSeek: 20000 * 0.045 / 1e6 + 1500 * 0.27 / 1e6 = 0.001305
    expect(priceModelCall('deepseek-ai/DeepSeek-V4.1-Flash-1017', tokens)).toBeCloseTo(0.001305, 10);
    // DeepSeek-1214 (together): 20000 * 0.075 / 1e6 + 1500 * 0.30 / 1e6 = 0.00195
    expect(priceModelCall('deepseek-ai/DeepSeek-V4.1-Flash-1214', tokens)).toBeCloseTo(0.00195, 10);
  });

  it('prices one million uncached Qwen input tokens at $0.06', () => {
    expect(priceModelCall('Qwen/Qwen4-35B-A3B', {
      inputTokens: 1_000_000,
      outputTokens: 0,
      cachedInputTokens: 0,
    })).toBe(0.06);
  });
});
