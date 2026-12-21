/**
 * Boty runtime - OpenAI-compatible harness with HF router support and caching
 */

import type {
  Runtime,
  RuntimeMessage,
  CompletionRequest,
  CompletionResponse,
  StreamEvent,
  TokenEvent,
  UsageEvent,
} from './runtime.js';

export interface BotyConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  providerSuffix?: string;
}

/**
 * Boty runtime implementation using OpenAI-compatible endpoints
 * Supports HuggingFace router with provider pinning
 */
export class BotyRuntime implements Runtime {
  private baseUrl: string;
  private apiKey: string;
  private model: string;
  private providerSuffix: string;

  constructor(config: BotyConfig) {
    this.baseUrl = config.baseUrl;
    this.apiKey = config.apiKey;
    this.model = config.model;
    this.providerSuffix = config.providerSuffix ?? '';
  }

  async complete(request: CompletionRequest): Promise<CompletionResponse> {
    const { default: OpenAI } = await import('openai');
    
    // Apply provider suffix to model for HF router pinning
    const modelWithProvider = this.model + this.providerSuffix;
    
    const client = new OpenAI({
      baseURL: this.baseUrl,
      apiKey: this.apiKey,
    });

    // Transform messages to support caching
    // Stable prefix (system/context) marked for caching, volatile content last
    const messages = this.prepareMessagesForCaching(request.messages);

    const response = await client.chat.completions.create({
      model: modelWithProvider,
      messages,
      temperature: request.temperature ?? 0.7,
      max_tokens: request.maxTokens ?? null,
    });

    const content = response.choices[0]?.message?.content ?? '';
    const usage = response.usage;

    if (!usage) {
      throw new Error('No usage information returned from API');
    }

    // Extract cache info if available (some providers return this in usage)
    const cacheInfo = this.extractCacheInfo(response);

    return {
      content,
      usage: {
        promptTokens: usage.prompt_tokens,
        completionTokens: usage.completion_tokens,
        cachedTokens: this.extractCachedTokens(response),
        totalTokens: usage.total_tokens,
      },
      cacheInfo,
    };
  }

  async streamComplete(
    request: CompletionRequest,
    onEvent: (event: StreamEvent) => void
  ): Promise<CompletionResponse> {
    const { default: OpenAI } = await import('openai');
    
    const modelWithProvider = this.model + this.providerSuffix;
    
    const client = new OpenAI({
      baseURL: this.baseUrl,
      apiKey: this.apiKey,
    });

    const messages = this.prepareMessagesForCaching(request.messages);

    const stream = await client.chat.completions.create({
      model: modelWithProvider,
      messages,
      temperature: request.temperature ?? 0.7,
      max_tokens: request.maxTokens ?? null,
      stream: true,
    });

    let fullContent = '';
    let tokenIndex = 0;
    let promptTokens = 0;
    let completionTokens = 0;
    let cachedTokens = 0;

    for await (const chunk of stream) {
      const delta = chunk.choices[0]?.delta;
      
      if (delta?.content) {
        const tokenEvent: TokenEvent = {
          type: 'token',
          timestamp: Date.now(),
          data: {
            token: delta.content,
            index: tokenIndex++,
          },
        };
        onEvent(tokenEvent);
        fullContent += delta.content;
        completionTokens++;
      }

      // Some providers send usage in the final chunk
      if (chunk.usage) {
        promptTokens = chunk.usage.prompt_tokens;
        completionTokens = chunk.usage.completion_tokens;
        cachedTokens = this.extractCachedTokens(chunk);
      }
    }

    // If usage wasn't in stream, estimate it
    if (promptTokens === 0) {
      promptTokens = this.estimateTokens(messages.map(m => m.content).join(' '));
    }

    const totalTokens = promptTokens + completionTokens;

    const usageEvent: UsageEvent = {
      type: 'usage',
      timestamp: Date.now(),
      data: {
        promptTokens,
        completionTokens,
        cachedTokens,
        totalTokens,
      },
    };
    onEvent(usageEvent);

    return {
      content: fullContent,
      usage: {
        promptTokens,
        completionTokens,
        cachedTokens,
        totalTokens,
      },
    };
  }

  getName(): string {
    return 'boty';
  }

  getModel(): string {
    return this.model;
  }

  /**
   * Prepare messages for caching optimization
   * Stable prefix (system messages, repo context) first, volatile content last
   */
  private prepareMessagesForCaching(messages: RuntimeMessage[]): RuntimeMessage[] {
    // Identify stable vs volatile messages
    const stable: RuntimeMessage[] = [];
    const volatile: RuntimeMessage[] = [];

    for (const msg of messages) {
      // System messages and long context are stable (cacheable)
      if (msg.role === 'system' || msg.content.length > 500) {
        stable.push(msg);
      } else {
        volatile.push(msg);
      }
    }

    // Return stable messages first (for caching), then volatile
    return [...stable, ...volatile];
  }

  /**
   * Extract cached token count from response
   * Different providers may return this in different formats
   */
  private extractCachedTokens(response: unknown): number {
    // Try to extract from usage object
    const usage = (response as { usage?: { cached_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } } }).usage;
    if (usage?.cached_tokens) {
      return usage.cached_tokens;
    }
    if (usage?.prompt_tokens_details?.cached_tokens) {
      return usage.prompt_tokens_details.cached_tokens;
    }
    return 0;
  }

  /**
   * Extract cache hit/created info from response
   */
  private extractCacheInfo(response: unknown): { cacheHit: boolean; cacheCreated: boolean } {
    const usage = (response as { usage?: { cached_tokens?: number } }).usage;
    const cachedTokens = this.extractCachedTokens(response);
    
    return {
      cacheHit: cachedTokens > 0,
      cacheCreated: usage !== undefined && cachedTokens === 0,
    };
  }

  /**
   * Rough token estimation (for when usage isn't provided in stream)
   * ~4 characters per token is a common approximation
   */
  private estimateTokens(text: string): number {
    return Math.ceil(text.length / 4);
  }
}
