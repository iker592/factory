import { OpenAIModel } from './model.js';
import type { Model } from './model.js';
import type { NodeRole } from './dag-types.js';

export interface RoleModelConfig {
  baseURL: string;
  apiKey: string;
  model: string;
}

export function createRoleModels(): Map<NodeRole, Model> {
  const roles: NodeRole[] = ['builder', 'verifier', 'reviewer'];
  const models = new Map<NodeRole, Model>();

  for (const role of roles) {
    const baseURL = process.env[`FACTORY_${role.toUpperCase()}_BASE_URL`] ?? 'https://router.huggingface.co/v1';
    const apiKey = process.env[`FACTORY_${role.toUpperCase()}_API_KEY`];
    const model = process.env[`FACTORY_${role.toUpperCase()}_MODEL`] ?? getDefaultModel(role);

    if (!apiKey) {
      throw new Error(`FACTORY_${role.toUpperCase()}_API_KEY environment variable is required`);
    }

    models.set(role, new OpenAIModel(baseURL, apiKey, model));
  }

  return models;
}

function getDefaultModel(role: NodeRole): string {
  switch (role) {
    case 'builder':
      return 'Qwen/Qwen2.5-Coder-32B-Instruct';
    case 'verifier':
      return 'Qwen/Qwen2.5-Coder-32B-Instruct';
    case 'reviewer':
      return 'deepseek-ai/DeepSeek-V3';
    default:
      return 'Qwen/Qwen2.5-Coder-32B-Instruct';
  }
}

export function createCoordinatorModel(): Model {
  const baseURL = process.env['FACTORY_COORDINATOR_BASE_URL'] ?? 'https://api.anthropic.com/v1';
  const apiKey = process.env['FACTORY_COORDINATOR_API_KEY'];
  const model = process.env['FACTORY_COORDINATOR_MODEL'] ?? 'claude-opus-5.5';

  if (!apiKey) {
    throw new Error('FACTORY_COORDINATOR_API_KEY environment variable is required');
  }

  return new OpenAIModel(baseURL, apiKey, model);
}
