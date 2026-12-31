import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DEFAULT_ROLE_CONFIG, getModelConfig, validateApiKeys, loadRoleConfig } from '../packages/sdk/src/config.js';
import type { SwarmRole } from '../packages/sdk/src/config.js';
import { HF_PRICES } from '../packages/sdk/src/hf-prices.js';

describe('Configuration', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  describe('DEFAULT_ROLE_CONFIG', () => {
    it('should have correct coordinator config', () => {
      const config = DEFAULT_ROLE_CONFIG.coordinator;
      
      expect(config.model).toBe('claude-opus-5-5');
      expect(config.runtime).toBe('claude-code');
      expect(config.apiKeyEnvVar).toBe('ANTHROPIC_API_KEY');
    });

    it('should have correct builder config with HF router', () => {
      const config = DEFAULT_ROLE_CONFIG.builder;
      
      expect(config.model).toBe('deepseek-ai/DeepSeek-V4.1-Flash-1214');
      expect(config.runtime).toBe('boty');
      expect(config.baseUrl).toBe('https://router.huggingface.co/v1');
      expect(config.apiKeyEnvVar).toBe('HF_API_KEY');
      expect(config.providerSuffix).toBe(':together');
    });

    it('should have correct verifier config', () => {
      const config = DEFAULT_ROLE_CONFIG.verifier;
      
      expect(config.model).toBe('Qwen/Qwen4-35B-A3B');
      expect(config.runtime).toBe('boty');
      expect(config.baseUrl).toBe('https://router.huggingface.co/v1');
      expect(config.providerSuffix).toBe(':primeintellect');
    });

    it('should have correct reviewer config', () => {
      const config = DEFAULT_ROLE_CONFIG.reviewer;
      
      expect(config.model).toBe('deepseek-ai/DeepSeek-V4.1-Flash-1214');
      expect(config.runtime).toBe('boty');
      expect(config.baseUrl).toBe('https://router.huggingface.co/v1');
      expect(config.providerSuffix).toBe(':together');
    });

    it('should have correct fallback coordinator config', () => {
      const config = DEFAULT_ROLE_CONFIG.fallback_coordinator;
      
      expect(config.model).toBe('deepseek-ai/DeepSeek-V4.1-Flash-1017');
      expect(config.runtime).toBe('boty');
    });
  });

  describe('getModelConfig', () => {
    it('should return config for each role', () => {
      expect(getModelConfig('coordinator')).toBeDefined();
      expect(getModelConfig('builder')).toBeDefined();
      expect(getModelConfig('verifier')).toBeDefined();
      expect(getModelConfig('reviewer')).toBeDefined();
      expect(getModelConfig('fallback_coordinator')).toBeDefined();
    });

    it('should return correct model for role', () => {
      expect(getModelConfig('builder').model).toBe('deepseek-ai/DeepSeek-V4.1-Flash-1214');
      expect(getModelConfig('coordinator').model).toBe('claude-opus-5-5');
    });
  });

  describe('validateApiKeys', () => {
    it('should pass when all required keys are present', () => {
      process.env['ANTHROPIC_API_KEY'] = 'test-key-1';
      process.env['HF_API_KEY'] = 'test-key-2';

      expect(() => {
        validateApiKeys(loadRoleConfig());
      }).not.toThrow();
    });

    it('should throw when ANTHROPIC_API_KEY is missing', () => {
      process.env['HF_API_KEY'] = 'test-key';
      delete process.env['ANTHROPIC_API_KEY'];

      expect(() => {
        validateApiKeys(loadRoleConfig());
      }).toThrow('ANTHROPIC_API_KEY');
    });

    it('should throw when HF_API_KEY is missing', () => {
      process.env['ANTHROPIC_API_KEY'] = 'test-key';
      delete process.env['HF_API_KEY'];

      expect(() => {
        validateApiKeys(loadRoleConfig());
      }).toThrow('HF_API_KEY');
    });

    it('should list all missing keys in error message', () => {
      delete process.env['ANTHROPIC_API_KEY'];
      delete process.env['HF_API_KEY'];

      expect(() => {
        validateApiKeys(loadRoleConfig());
      }).toThrow(/ANTHROPIC_API_KEY.*HF_API_KEY/);
    });
  });

  describe('provider pinning', () => {
    it('fails when an HF role has no pinned price for its configured provider', () => {
      const priced: Array<[SwarmRole, string, string]> = [];
      for (const role of Object.keys(DEFAULT_ROLE_CONFIG) as SwarmRole[]) {
        const config = DEFAULT_ROLE_CONFIG[role];
        if (config.runtime !== 'boty') continue;
        const match = /^:([a-z0-9-]+)$/.exec(config.providerSuffix ?? '');
        const provider = match?.[1];
        if (provider === undefined) {
          throw new Error(`${role} has no HF provider colon suffix`);
        }
        priced.push([role, provider, HF_PRICES.models[config.model]?.provider ?? '']);
      }
      expect(priced).toEqual([
        ['builder', 'together', 'together'],
        ['verifier', 'primeintellect', 'primeintellect'],
        ['reviewer', 'together', 'together'],
        ['fallback_coordinator', 'cohere', 'cohere'],
      ]);
    });
  });
});
