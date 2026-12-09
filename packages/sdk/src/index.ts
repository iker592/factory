// Legacy exports (milestone 1)
export { Runner } from './runner.js';
export { RunLogger } from './logger.js';
export { OpenAIModel, createModelFromEnv } from './model.js';
export type { Model } from './model.js';
export type {
  FactoryConfig,
  TaskConfig,
  AttemptResult,
  RunResult,
  ModelRequest,
  ModelResponse,
} from './types.js';

// Inference layer (milestone 2)
export { BotyRuntime } from './boty-runtime.js';
export { ClaudeCodeRuntime, ClaudeUsageLimitError } from './claude-runtime.js';
export { RuntimeFactory } from './runtime-factory.js';
export { Coordinator } from './coordinator.js';
export { StreamWriter, StreamReader } from './streaming.js';
export { BudgetGuard, BudgetExceededError, estimateCost } from './usage.js';
export { DEFAULT_ROLE_CONFIG, loadRoleConfig, getModelConfig, validateApiKeys } from './config.js';

export type { Runtime, RuntimeMessage, CompletionRequest, CompletionResponse, StreamEvent } from './runtime.js';
export type { SwarmRole, ModelConfig, RoleConfig } from './config.js';
export type { UsageRecord } from './usage.js';
export type { TranscriptEntry } from './streaming.js';
