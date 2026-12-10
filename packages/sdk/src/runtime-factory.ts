/**
 * Runtime factory - creates the appropriate runtime based on configuration
 */

import type { Runtime } from './runtime.js';
import type { ModelConfig, SwarmRole } from './config.js';
import { getModelConfig } from './config.js';
import { BotyRuntime } from './boty-runtime.js';
import { ClaudeCodeRuntime } from './claude-runtime.js';

export class RuntimeFactory {
  /**
   * Create a runtime instance for a given role
   */
  static createForRole(role: SwarmRole): Runtime {
    const config = getModelConfig(role);
    return this.createFromConfig(config);
  }

  /**
   * Create a runtime instance from a model configuration
   */
  static createFromConfig(config: ModelConfig): Runtime {
    if (config.runtime === 'claude-code') {
      return new ClaudeCodeRuntime();
    }

    if (config.runtime === 'boty') {
      const apiKey = process.env[config.apiKeyEnvVar] ?? process.env['HF_TOKEN'];
      if (!apiKey) {
        throw new Error(`API key not found in environment variable: ${config.apiKeyEnvVar}`);
      }

      const botyConfig: {
        baseUrl: string;
        apiKey: string;
        model: string;
        providerSuffix?: string;
      } = {
        baseUrl: config.baseUrl,
        apiKey,
        model: config.model,
      };
      
      if (config.providerSuffix !== undefined) {
        botyConfig.providerSuffix = config.providerSuffix;
      }
      
      return new BotyRuntime(botyConfig);
    }

    const runtimeType: string = config.runtime;
    throw new Error(`Unknown runtime type: ${runtimeType}`);
  }

  /**
   * Create both primary and fallback runtimes for coordinator role
   */
  static createCoordinatorWithFallback(): { primary: Runtime; fallback: Runtime } {
    const primary = this.createForRole('coordinator');
    const fallback = this.createForRole('fallback_coordinator');
    
    return { primary, fallback };
  }
}
