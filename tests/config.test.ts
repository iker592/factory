import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DEFAULT_ROLE_CONFIG, getModelConfig, validateApiKeys, loadRoleConfig } from '../packages/sdk/src/config.js';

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
      
      expect(config.model).toBe('Qwen/Qwen4-35B-A3B');
      expect(config.runtime).toBe('boty');
      expect(config.baseUrl).toBe('https://router.huggingface.co/v1');
      expect(config.apiKeyEnvVar).toBe('HF_API_KEY');
      expect(config.providerSuffix).toContain('provider=together');
    });

    it('should have correct verifier config', () => {
      const config = DEFAULT_ROLE_CONFIG.verifier;
      
      expect(config.model).toBe('Qwen/Qwen4-35B-A3B');
      expect(config.runtime).toBe('boty');
      expect(config.baseUrl).toBe('https://router.huggingface.co/v1');
    });

    it('should have correct reviewer config', () => {
      const config = DEFAULT_ROLE_CONFIG.reviewer;
      
      expect(config.model).toBe('deepseek-ai/DeepSeek-V4.1-Flash-1017');
      expect(config.runtime).toBe('boty');
      expect(config.baseUrl).toBe('https://router.huggingface.co/v1');
      expect(config.providerSuffix).toContain('provider=together');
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
      expect(getModelConfig('builder').model).toBe('Qwen/Qwen4-35B-A3B');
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
    it('should pin provider to avoid DeepInfra', () => {
      const builderConfig = getModelConfig('builder');
      const reviewerConfig = getModelConfig('reviewer');
      
      // Verify provider suffix is set for HF router models
      expect(builderConfig.providerSuffix).toBeTruthy();
      expect(reviewerConfig.providerSuffix).toBeTruthy();
      
      // Verify it uses together provider
      expect(builderConfig.providerSuffix).toContain('provider=together');
      expect(reviewerConfig.providerSuffix).toContain('provider=together');
    });
  });
});
