/**
 * Role and model configuration system
 */

export type SwarmRole = 'coordinator' | 'builder' | 'verifier' | 'reviewer' | 'fallback_coordinator';

export interface ModelConfig {
  /**
   * Model identifier (e.g., "Qwen/Qwen4-35B-A3B")
   */
  model: string;

  /**
   * Runtime type: boty (OpenAI-compatible) or claude-code
   */
  runtime: 'boty' | 'claude-code';

  /**
   * API endpoint base URL
   */
  baseUrl: string;

  /**
   * Environment variable name containing the API key (not the key itself)
   */
  apiKeyEnvVar: string;

  /**
   * HF router provider for this model, as ":<name>" (colon syntax).
   * The name is the provider pinned for that model in hf-prices.ts.
   * Example: model "Qwen/Qwen4-35B-A3B" + suffix ":primeintellect".
   */
  providerSuffix?: string;

  /**
   * Optional temperature override
   */
  temperature?: number;

  /**
   * Optional max tokens override
   */
  maxTokens?: number;
}

export interface RoleConfig {
  coordinator: ModelConfig;
  builder: ModelConfig;
  verifier: ModelConfig;
  reviewer: ModelConfig;
  fallback_coordinator: ModelConfig;
}

/**
 * Default configuration following the design spec
 */
export const DEFAULT_ROLE_CONFIG: RoleConfig = {
  coordinator: {
    model: 'claude-opus-5-5',
    runtime: 'claude-code',
    baseUrl: '', // Claude Code doesn't use HTTP endpoint
    apiKeyEnvVar: 'ANTHROPIC_API_KEY',
  },
  builder: {
    model: 'deepseek-ai/DeepSeek-V4.1-Flash-1214',
    runtime: 'boty',
    baseUrl: 'https://router.huggingface.co/v1',
    apiKeyEnvVar: 'HF_API_KEY',
    providerSuffix: ':together',
  },
  verifier: {
    model: 'deepseek-ai/DeepSeek-V4.1-Flash-1214',
    runtime: 'boty',
    baseUrl: 'https://router.huggingface.co/v1',
    apiKeyEnvVar: 'HF_API_KEY',
    providerSuffix: ':together',
  },
  reviewer: {
    model: 'deepseek-ai/DeepSeek-V4.1-Flash-1214',
    runtime: 'boty',
    baseUrl: 'https://router.huggingface.co/v1',
    apiKeyEnvVar: 'HF_API_KEY',
    providerSuffix: ':together',
  },
  fallback_coordinator: {
    model: 'deepseek-ai/DeepSeek-V4.1-Flash-1017',
    runtime: 'boty',
    baseUrl: 'https://router.huggingface.co/v1',
    apiKeyEnvVar: 'HF_API_KEY',
    providerSuffix: ':cohere',
  },
};

/**
 * Load role configuration from environment or use defaults
 */
export function loadRoleConfig(): RoleConfig {
  // For now, return defaults. In future, could load from config file or env overrides
  return DEFAULT_ROLE_CONFIG;
}

/**
 * Get model configuration for a specific role
 */
export function getModelConfig(role: SwarmRole): ModelConfig {
  const config = loadRoleConfig();
  return config[role];
}

/**
 * Validate that required API keys are present in environment
 */
export function validateApiKeys(config: RoleConfig): void {
  const requiredKeys = new Set<string>();
  
  for (const role of Object.keys(config) as SwarmRole[]) {
    const modelConfig = config[role];
    if (modelConfig.apiKeyEnvVar) {
      requiredKeys.add(modelConfig.apiKeyEnvVar);
    }
  }

  const missing: string[] = [];
  for (const key of requiredKeys) {
    if (!process.env[key]) {
      missing.push(key);
    }
  }

  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  }
}
