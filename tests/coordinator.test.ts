import { describe, it, expect } from 'vitest';
import { Coordinator } from '../packages/sdk/src/coordinator.js';
import { ClaudeUsageLimitError } from '../packages/sdk/src/claude-runtime.js';
import type { Runtime, CompletionRequest, CompletionResponse, StreamEvent } from '../packages/sdk/src/runtime.js';

// Mock runtimes for testing
class MockRuntime implements Runtime {
  constructor(
    private name: string,
    private shouldFail: boolean = false
  ) {}

  async complete(_request: CompletionRequest): Promise<CompletionResponse> {
    await Promise.resolve(); // Satisfy eslint require-await
    
    if (this.shouldFail) {
      throw new ClaudeUsageLimitError('Usage limit exceeded for testing');
    }

    return {
      content: `Response from ${this.name}`,
      usage: {
        promptTokens: 10,
        completionTokens: 5,
        cachedTokens: 0,
        totalTokens: 15,
      },
    };
  }

  async streamComplete(
    _request: CompletionRequest,
    onEvent: (event: StreamEvent) => void
  ): Promise<CompletionResponse> {
    await Promise.resolve(); // Satisfy eslint require-await
    
    if (this.shouldFail) {
      throw new ClaudeUsageLimitError('Usage limit exceeded for testing');
    }

    // Emit some events
    onEvent({
      type: 'token',
      timestamp: Date.now(),
      data: { token: 'test', index: 0 },
    });

    onEvent({
      type: 'usage',
      timestamp: Date.now(),
      data: {
        promptTokens: 10,
        completionTokens: 5,
        cachedTokens: 0,
        totalTokens: 15,
      },
    });

    return {
      content: `Stream response from ${this.name}`,
      usage: {
        promptTokens: 10,
        completionTokens: 5,
        cachedTokens: 0,
        totalTokens: 15,
      },
    };
  }

  getName(): string {
    return this.name;
  }

  getModel(): string {
    return `${this.name}-model`;
  }
}

describe('Coordinator', () => {
  describe('complete', () => {
    it('should use primary runtime when available', async () => {
      const primary = new MockRuntime('primary');
      const fallback = new MockRuntime('fallback');
      const coordinator = new Coordinator(primary, fallback);

      const request: CompletionRequest = {
        messages: [{ role: 'user', content: 'test' }],
      };

      const result = await coordinator.complete(request);

      expect(result.usedRuntime).toBe('primary');
      expect(result.response.content).toContain('primary');
    });

    it('should fallback to secondary when primary hits usage limit', async () => {
      const primary = new MockRuntime('primary', true); // Will throw usage limit error
      const fallback = new MockRuntime('fallback');
      const coordinator = new Coordinator(primary, fallback);

      const request: CompletionRequest = {
        messages: [{ role: 'user', content: 'test' }],
      };

      const result = await coordinator.complete(request);

      expect(result.usedRuntime).toBe('fallback');
      expect(result.response.content).toContain('fallback');
    });

    it('should stay on fallback after switching', async () => {
      const primary = new MockRuntime('primary', true);
      const fallback = new MockRuntime('fallback');
      const coordinator = new Coordinator(primary, fallback);

      const request: CompletionRequest = {
        messages: [{ role: 'user', content: 'test' }],
      };

      // First request triggers switch
      const result1 = await coordinator.complete(request);
      expect(result1.usedRuntime).toBe('fallback');

      // Second request should still use fallback
      const result2 = await coordinator.complete(request);
      expect(result2.usedRuntime).toBe('fallback');
    });

    it('should report current runtime correctly', async () => {
      const primary = new MockRuntime('primary', true);
      const fallback = new MockRuntime('fallback');
      const coordinator = new Coordinator(primary, fallback);

      expect(coordinator.getCurrentRuntime()).toBe('primary');

      const request: CompletionRequest = {
        messages: [{ role: 'user', content: 'test' }],
      };

      await coordinator.complete(request);

      expect(coordinator.getCurrentRuntime()).toBe('fallback');
    });
  });

  describe('streamComplete', () => {
    it('should stream from primary runtime when available', async () => {
      const primary = new MockRuntime('primary');
      const fallback = new MockRuntime('fallback');
      const coordinator = new Coordinator(primary, fallback);

      const request: CompletionRequest = {
        messages: [{ role: 'user', content: 'test' }],
      };

      const events: StreamEvent[] = [];
      const result = await coordinator.streamComplete(request, (event) => {
        events.push(event);
      });

      expect(result.usedRuntime).toBe('primary');
      expect(result.response.content).toContain('primary');
      expect(events.length).toBeGreaterThan(0);
    });

    it('should emit error event and fallback when primary hits usage limit', async () => {
      const primary = new MockRuntime('primary', true);
      const fallback = new MockRuntime('fallback');
      const coordinator = new Coordinator(primary, fallback);

      const request: CompletionRequest = {
        messages: [{ role: 'user', content: 'test' }],
      };

      const events: StreamEvent[] = [];
      const result = await coordinator.streamComplete(request, (event) => {
        events.push(event);
      });

      expect(result.usedRuntime).toBe('fallback');
      expect(result.response.content).toContain('fallback');
      
      // Should have emitted an error event about the fallback
      const errorEvents = events.filter(e => e.type === 'error');
      expect(errorEvents.length).toBeGreaterThan(0);
      
      const fallbackError = errorEvents.find(e => 
        'code' in (e.data as object) && 
        (e.data as { code: string }).code === 'COORDINATOR_FALLBACK'
      );
      expect(fallbackError).toBeDefined();
    });

    it('should stream successfully from fallback after switch', async () => {
      const primary = new MockRuntime('primary', true);
      const fallback = new MockRuntime('fallback');
      const coordinator = new Coordinator(primary, fallback);

      const request: CompletionRequest = {
        messages: [{ role: 'user', content: 'test' }],
      };

      // First request switches to fallback
      await coordinator.streamComplete(request, () => {});

      // Second request should stream from fallback
      const events: StreamEvent[] = [];
      const result = await coordinator.streamComplete(request, (event) => {
        events.push(event);
      });

      expect(result.usedRuntime).toBe('fallback');
      
      // Should have token and usage events from fallback
      expect(events.some(e => e.type === 'token')).toBe(true);
      expect(events.some(e => e.type === 'usage')).toBe(true);
    });
  });

  describe('manual control', () => {
    it('should allow manual switch to fallback', () => {
      const primary = new MockRuntime('primary');
      const fallback = new MockRuntime('fallback');
      const coordinator = new Coordinator(primary, fallback);

      expect(coordinator.getCurrentRuntime()).toBe('primary');
      
      coordinator.switchToFallback();
      
      expect(coordinator.getCurrentRuntime()).toBe('fallback');
    });

    it('should use fallback after manual switch', async () => {
      const primary = new MockRuntime('primary');
      const fallback = new MockRuntime('fallback');
      const coordinator = new Coordinator(primary, fallback);

      coordinator.switchToFallback();

      const request: CompletionRequest = {
        messages: [{ role: 'user', content: 'test' }],
      };

      const result = await coordinator.complete(request);
      
      expect(result.usedRuntime).toBe('fallback');
      expect(result.response.content).toContain('fallback');
    });
  });

  describe('error handling', () => {
    it('should propagate non-usage-limit errors', async () => {
      const failingRuntime: Runtime = {
        async complete() {
          await Promise.resolve(); // Satisfy eslint require-await
          throw new Error('Some other error');
        },
        async streamComplete() {
          await Promise.resolve(); // Satisfy eslint require-await
          throw new Error('Some other error');
        },
        getName() {
          return 'failing';
        },
        getModel() {
          return 'failing-model';
        },
      };

      const fallback = new MockRuntime('fallback');
      const coordinator = new Coordinator(failingRuntime, fallback);

      const request: CompletionRequest = {
        messages: [{ role: 'user', content: 'test' }],
      };

      await expect(coordinator.complete(request)).rejects.toThrow('Some other error');
    });
  });
});
