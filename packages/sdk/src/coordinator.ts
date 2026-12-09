/**
 * Coordinator with automatic fallback on usage limit
 */

import type { Runtime, CompletionRequest, CompletionResponse, StreamEvent } from './runtime.js';
import { ClaudeUsageLimitError } from './claude-runtime.js';
import { RuntimeFactory } from './runtime-factory.js';

export interface CoordinatorRun {
  usedRuntime: 'primary' | 'fallback';
  response: CompletionResponse;
}

/**
 * Coordinator that uses Claude Code/Opus 5.5 with automatic DeepSeek fallback
 * when the 5h usage window is exhausted
 */
export class Coordinator {
  private primary: Runtime;
  private fallback: Runtime;
  private currentRuntime: 'primary' | 'fallback' = 'primary';

  constructor(primary?: Runtime, fallback?: Runtime) {
    if (primary && fallback) {
      this.primary = primary;
      this.fallback = fallback;
    } else {
      const runtimes = RuntimeFactory.createCoordinatorWithFallback();
      this.primary = runtimes.primary;
      this.fallback = runtimes.fallback;
    }
  }

  /**
   * Execute a completion with automatic fallback on usage limit
   */
  async complete(request: CompletionRequest): Promise<CoordinatorRun> {
    // Try primary runtime first
    if (this.currentRuntime === 'primary') {
      try {
        const response = await this.primary.complete(request);
        return {
          usedRuntime: 'primary',
          response,
        };
      } catch (error) {
        if (error instanceof ClaudeUsageLimitError) {
          console.warn('Claude usage limit hit, switching to fallback coordinator');
          this.currentRuntime = 'fallback';
        } else {
          throw error;
        }
      }
    }

    // Use fallback runtime
    const response = await this.fallback.complete(request);
    return {
      usedRuntime: 'fallback',
      response,
    };
  }

  /**
   * Execute a streaming completion with automatic fallback
   */
  async streamComplete(
    request: CompletionRequest,
    onEvent: (event: StreamEvent) => void
  ): Promise<CoordinatorRun> {
    // Try primary runtime first
    if (this.currentRuntime === 'primary') {
      try {
        const response = await this.primary.streamComplete(request, onEvent);
        return {
          usedRuntime: 'primary',
          response,
        };
      } catch (error) {
        if (error instanceof ClaudeUsageLimitError) {
          console.warn('Claude usage limit hit, switching to fallback coordinator');
          this.currentRuntime = 'fallback';
          
          // Emit error event about the fallback
          onEvent({
            type: 'error',
            timestamp: Date.now(),
            data: {
              message: 'Switched to fallback coordinator due to usage limit',
              code: 'COORDINATOR_FALLBACK',
            },
          });
        } else {
          throw error;
        }
      }
    }

    // Use fallback runtime
    const response = await this.fallback.streamComplete(request, onEvent);
    return {
      usedRuntime: 'fallback',
      response,
    };
  }

  /**
   * Get the current active runtime name
   */
  getCurrentRuntime(): 'primary' | 'fallback' {
    return this.currentRuntime;
  }

  /**
   * Manually switch to fallback (for testing or manual override)
   */
  switchToFallback(): void {
    this.currentRuntime = 'fallback';
  }
}
