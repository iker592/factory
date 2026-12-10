import type { ModelRequest, ModelResponse } from './types.js';

export interface Model {
  propose(request: ModelRequest): Promise<ModelResponse>;
  getName(): string;
}

export class OpenAIModel implements Model {
  private baseURL: string;
  private apiKey: string;
  private model: string;

  constructor(baseURL: string, apiKey: string, model: string) {
    this.baseURL = baseURL;
    this.apiKey = apiKey;
    this.model = model;
  }

  async propose(request: ModelRequest): Promise<ModelResponse> {
    const { default: OpenAI } = await import('openai');
    const client = new OpenAI({
      baseURL: this.baseURL,
      apiKey: this.apiKey,
    });

    let prompt = `Task: ${request.task}\n\nCurrent code:\n${request.currentCode}\n\n`;
    
    if (request.previousAttempts.length > 0) {
      prompt += 'Previous attempts:\n';
      for (const attempt of request.previousAttempts) {
        prompt += `\nProposed code:\n${attempt.proposedCode}\n\nCheck output:\n${attempt.checkOutput}\n`;
      }
    }
    
    prompt += '\nProvide the complete corrected code:';

    const response = await client.chat.completions.create({
      model: this.model,
      messages: [
        {
          role: 'system',
          content: 'You are a code generator. Return only the complete code, no explanation.',
        },
        {
          role: 'user',
          content: prompt,
        },
      ],
    });

    const content = response.choices[0]?.message.content;
    if (!content) {
      throw new Error('No response from model');
    }

    return { code: content };
  }

  getName(): string {
    return this.model;
  }
}

export function createModelFromEnv(): Model {
  const baseURL = process.env['FACTORY_BASE_URL'] ?? 'https://api.openai.com/v1';
  const apiKey = process.env['FACTORY_API_KEY'] ?? process.env['HF_TOKEN'];
  const model = process.env['FACTORY_MODEL'] ?? 'gpt-4o-mini';

  if (!apiKey) {
    throw new Error('FACTORY_API_KEY or HF_TOKEN environment variable is required');
  }

  return new OpenAIModel(baseURL, apiKey, model);
}
