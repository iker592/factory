import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { RuntimeFactory } from '../packages/sdk/src/runtime-factory.js';
import { BotyRuntime } from '../packages/sdk/src/boty-runtime.js';
import { ClaudeCodeRuntime } from '../packages/sdk/src/claude-runtime.js';

describe('RuntimeFactory', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    process.env['ANTHROPIC_API_KEY'] = 'test-anthropic-key';
    process.env['HF_API_KEY'] = 'test-hf-key';
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  describe('createForRole', () => {
    it('should create Claude Code runtime for coordinator', () => {
      const runtime = RuntimeFactory.createForRole('coordinator');
      
      expect(runtime).toBeInstanceOf(ClaudeCodeRuntime);
      expect(runtime.getName()).toBe('claude-code');
      expect(runtime.getModel()).toBe('claude-opus-5-5');
    });

    it('should create Boty runtime for builder', () => {
      const runtime = RuntimeFactory.createForRole('builder');
      
      expect(runtime).toBeInstanceOf(BotyRuntime);
      expect(runtime.getName()).toBe('boty');
      expect(runtime.getModel()).toBe('deepseek-ai/DeepSeek-V4.1-Flash-1214');
    });

    it('should create Boty runtime for verifier', () => {
      const runtime = RuntimeFactory.createForRole('verifier');
      
      expect(runtime).toBeInstanceOf(BotyRuntime);
      expect(runtime.getName()).toBe('boty');
      expect(runtime.getModel()).toBe('deepseek-ai/DeepSeek-V4.1-Flash-1214');
    });

    it('should create Boty runtime for reviewer', () => {
      const runtime = RuntimeFactory.createForRole('reviewer');
      
      expect(runtime).toBeInstanceOf(BotyRuntime);
      expect(runtime.getName()).toBe('boty');
      expect(runtime.getModel()).toBe('deepseek-ai/DeepSeek-V4.1-Flash-1214');
    });

    it('should create Boty runtime for fallback coordinator', () => {
      const runtime = RuntimeFactory.createForRole('fallback_coordinator');
      
      expect(runtime).toBeInstanceOf(BotyRuntime);
      expect(runtime.getName()).toBe('boty');
      expect(runtime.getModel()).toBe('deepseek-ai/DeepSeek-V4.1-Flash-1017');
    });
  });

  describe('createCoordinatorWithFallback', () => {
    it('should create both primary and fallback runtimes', () => {
      const { primary, fallback } = RuntimeFactory.createCoordinatorWithFallback();
      
      expect(primary).toBeInstanceOf(ClaudeCodeRuntime);
      expect(fallback).toBeInstanceOf(BotyRuntime);
      
      expect(primary.getName()).toBe('claude-code');
      expect(fallback.getName()).toBe('boty');
    });

    it('should create different models for primary and fallback', () => {
      const { primary, fallback } = RuntimeFactory.createCoordinatorWithFallback();
      
      expect(primary.getModel()).toBe('claude-opus-5-5');
      expect(fallback.getModel()).toBe('deepseek-ai/DeepSeek-V4.1-Flash-1017');
    });
  });

  describe('error handling', () => {
    it('should throw when API key is missing', () => {
      delete process.env['HF_API_KEY'];
      delete process.env['HF_TOKEN'];
      
      expect(() => {
        RuntimeFactory.createForRole('builder');
      }).toThrow('HF_API_KEY');
    });

    it('should throw when creating unknown runtime type', () => {
      const invalidConfig = {
        model: 'test',
        runtime: 'unknown' as 'boty',
        baseUrl: '',
        apiKeyEnvVar: 'TEST_KEY',
      };

      expect(() => {
        RuntimeFactory.createFromConfig(invalidConfig);
      }).toThrow('Unknown runtime type');
    });
  });
});
