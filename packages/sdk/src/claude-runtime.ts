/**
 * Claude Code runtime adapter - drives headless Claude Code for Opus coordinator
 */

import { spawn, type ChildProcess } from 'child_process';
import { createInterface } from 'readline';
import type {
  Runtime,
  RuntimeMessage,
  CompletionRequest,
  CompletionResponse,
  StreamEvent,
  TokenEvent,
  UsageEvent,
  ErrorEvent,
} from './runtime.js';

export interface ClaudeCodeConfig {
  /**
   * Path to claude CLI (default: 'claude')
   */
  claudePath?: string;
}

/**
 * Error thrown when Claude usage limit is hit (5h window exhausted)
 */
export class ClaudeUsageLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClaudeUsageLimitError';
  }
}

/**
 * Claude Code runtime implementation using headless claude -p
 * Streams JSON output and detects usage limit errors for fallback
 */
export class ClaudeCodeRuntime implements Runtime {
  private claudePath: string;

  constructor(config: ClaudeCodeConfig = {}) {
    this.claudePath = config.claudePath ?? 'claude';
  }

  async complete(request: CompletionRequest): Promise<CompletionResponse> {
    // For non-streaming, still use streaming internally and collect
    let fullContent = '';
    let usage = {
      promptTokens: 0,
      completionTokens: 0,
      cachedTokens: 0,
      totalTokens: 0,
    };

    await this.streamComplete(request, (event) => {
      if (event.type === 'token') {
        fullContent += (event.data as { token: string }).token;
      } else if (event.type === 'usage') {
        usage = event.data as typeof usage;
      }
    });

    return {
      content: fullContent,
      usage,
    };
  }

  async streamComplete(
    request: CompletionRequest,
    onEvent: (event: StreamEvent) => void
  ): Promise<CompletionResponse> {
    // Build the prompt from messages
    const prompt = this.buildPrompt(request.messages);

    return new Promise((resolve, reject) => {
      const process = this.spawnClaude(prompt);
      
      let fullContent = '';
      let usage = {
        promptTokens: 0,
        completionTokens: 0,
        cachedTokens: 0,
        totalTokens: 0,
      };
      let hasError = false;

      if (!process.stdout) {
        reject(new Error('process.stdout is not available'));
        return;
      }

      const readline = createInterface({
        input: process.stdout,
        crlfDelay: Infinity,
      });

      readline.on('line', (line) => {
        try {
          const event = JSON.parse(line) as { type: string; data?: unknown };
          this.handleStreamEvent(event, onEvent, (content) => {
            fullContent += content;
          }, (u) => {
            usage = u;
          });
        } catch {
          // Not JSON, might be a plain text error
          if (this.isUsageLimitError(line)) {
            hasError = true;
            const errorEvent: ErrorEvent = {
              type: 'error',
              timestamp: Date.now(),
              data: {
                message: 'Claude usage limit exceeded (5h window exhausted)',
                code: 'USAGE_LIMIT',
              },
            };
            onEvent(errorEvent);
            reject(new ClaudeUsageLimitError(line));
          }
        }
      });

      const stderrChunks: string[] = [];
      if (!process.stderr) {
        reject(new Error('process.stderr is not available'));
        return;
      }
      
      process.stderr.on('data', (data: Buffer) => {
        const text = data.toString();
        stderrChunks.push(text);
        
        if (this.isUsageLimitError(text)) {
          hasError = true;
          const errorEvent: ErrorEvent = {
            type: 'error',
            timestamp: Date.now(),
            data: {
              message: 'Claude usage limit exceeded',
              code: 'USAGE_LIMIT',
            },
          };
          onEvent(errorEvent);
          reject(new ClaudeUsageLimitError(text));
        }
      });

      process.on('close', (code) => {
        if (hasError) {
          return; // Error already handled
        }

        if (code !== 0) {
          const stderr = stderrChunks.join('');
          reject(new Error(`Claude process exited with code ${code}: ${stderr}`));
          return;
        }

        const usageEvent: UsageEvent = {
          type: 'usage',
          timestamp: Date.now(),
          data: usage,
        };
        onEvent(usageEvent);

        resolve({
          content: fullContent,
          usage,
        });
      });

      process.on('error', (error) => {
        reject(new Error(`Failed to spawn claude: ${error.message}`));
      });
    });
  }

  getName(): string {
    return 'claude-code';
  }

  getModel(): string {
    return 'claude-opus-5-5';
  }

  /**
   * Spawn the claude CLI process with streaming JSON output
   */
  private spawnClaude(prompt: string): ChildProcess {
    // Use -p for prompt mode with stream-json output
    const args = ['-p', prompt, '--format', 'stream-json'];
    
    return spawn(this.claudePath, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  }

  /**
   * Build a prompt string from messages
   * Claude Code accepts a single prompt string
   */
  private buildPrompt(messages: RuntimeMessage[]): string {
    const parts: string[] = [];
    
    for (const msg of messages) {
      if (msg.role === 'system') {
        parts.push(`System: ${msg.content}`);
      } else if (msg.role === 'user') {
        parts.push(`User: ${msg.content}`);
      } else if (msg.role === 'assistant') {
        parts.push(`Assistant: ${msg.content}`);
      }
    }
    
    return parts.join('\n\n');
  }

  /**
   * Handle a streaming event from claude stream-json output
   */
  private handleStreamEvent(
    event: { type: string; data?: unknown },
    onEvent: (event: StreamEvent) => void,
    onContent: (content: string) => void,
    onUsage: (usage: { promptTokens: number; completionTokens: number; cachedTokens: number; totalTokens: number }) => void
  ): void {
    switch (event.type) {
      case 'content_block_delta': {
        const delta = event.data as { text?: string };
        if (delta.text) {
          onContent(delta.text);
          const tokenEvent: TokenEvent = {
            type: 'token',
            timestamp: Date.now(),
            data: {
              token: delta.text,
              index: 0, // Will be updated by caller
            },
          };
          onEvent(tokenEvent);
        }
        break;
      }
      
      case 'message_start': {
        const data = event.data as { usage?: { input_tokens?: number; cache_read_input_tokens?: number } };
        if (data.usage) {
          const promptTokens = data.usage.input_tokens ?? 0;
          const cachedTokens = data.usage.cache_read_input_tokens ?? 0;
          onUsage({
            promptTokens,
            completionTokens: 0,
            cachedTokens,
            totalTokens: promptTokens,
          });
        }
        break;
      }
      
      case 'message_delta': {
        const data = event.data as { usage?: { output_tokens?: number } };
        if (data.usage?.output_tokens) {
          // Update completion tokens incrementally
          onUsage({
            promptTokens: 0,
            completionTokens: data.usage.output_tokens,
            cachedTokens: 0,
            totalTokens: data.usage.output_tokens,
          });
        }
        break;
      }
    }
  }

  /**
   * Check if an error message indicates usage limit hit
   */
  private isUsageLimitError(text: string): boolean {
    const patterns = [
      /usage limit/i,
      /rate limit/i,
      /quota exceeded/i,
      /5.*hour.*window/i,
    ];
    
    return patterns.some(pattern => pattern.test(text));
  }
}
