import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer, type Server } from 'http';
import { BotyRuntime } from '../packages/sdk/src/boty-runtime.js';
import type { CompletionRequest, StreamEvent } from '../packages/sdk/src/runtime.js';

describe('BotyRuntime', () => {
  let server: Server;
  let serverPort: number;
  let baseUrl: string;

  beforeAll(async () => {
    // Create a fake HTTP server that mimics OpenAI API
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => {
        body += chunk.toString();
      });

      req.on('end', () => {
        const request = JSON.parse(body) as { stream?: boolean; messages?: unknown[] };

        // Check if streaming is requested
        if (request.stream === true) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          
          // Send streaming chunks
          const chunks = [
            'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1234567890,"model":"test-model","choices":[{"index":0,"delta":{"role":"assistant","content":"Hello"},"finish_reason":null}]}\n\n',
            'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1234567890,"model":"test-model","choices":[{"index":0,"delta":{"content":" world"},"finish_reason":null}]}\n\n',
            'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1234567890,"model":"test-model","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}\n\n',
            'data: [DONE]\n\n',
          ];

          for (const chunk of chunks) {
            res.write(chunk);
          }
          res.end();
        } else {
          // Non-streaming response
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id: 'chatcmpl-1',
            object: 'chat.completion',
            created: 1234567890,
            model: 'test-model',
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: 'Hello world',
                },
                finish_reason: 'stop',
              },
            ],
            usage: {
              prompt_tokens: 10,
              completion_tokens: 2,
              total_tokens: 12,
              prompt_tokens_details: {
                cached_tokens: 5,
              },
            },
          }));
        }
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          serverPort = addr.port;
          baseUrl = `http://localhost:${serverPort}`;
          resolve();
        }
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });

  it('should complete a non-streaming request', async () => {
    const runtime = new BotyRuntime({
      baseUrl,
      apiKey: 'test-key',
      model: 'test-model',
    });

    const request: CompletionRequest = {
      messages: [
        { role: 'system', content: 'You are a helpful assistant' },
        { role: 'user', content: 'Hello' },
      ],
    };

    const response = await runtime.complete(request);

    expect(response.content).toBe('Hello world');
    expect(response.usage.promptTokens).toBe(10);
    expect(response.usage.completionTokens).toBe(2);
    expect(response.usage.cachedTokens).toBe(5);
    expect(response.usage.totalTokens).toBe(12);
  });

  it('should handle streaming requests', async () => {
    const runtime = new BotyRuntime({
      baseUrl,
      apiKey: 'test-key',
      model: 'test-model',
    });

    const request: CompletionRequest = {
      messages: [
        { role: 'user', content: 'Hello' },
      ],
      stream: true,
    };

    const events: StreamEvent[] = [];
    const response = await runtime.streamComplete(request, (event) => {
      events.push(event);
    });

    expect(response.content).toContain('Hello');
    expect(response.content).toContain('world');
    
    // Check that we received token events
    const tokenEvents = events.filter((e: { type: string }) => e.type === 'token');
    expect(tokenEvents.length).toBeGreaterThan(0);
    
    // Check that we received a usage event
    const usageEvents = events.filter(e => e.type === 'usage');
    expect(usageEvents.length).toBe(1);
  });

  it('should apply provider suffix to model', async () => {
    const runtime = new BotyRuntime({
      baseUrl,
      apiKey: 'test-key',
      model: 'Qwen/Qwen4-35B-A3B',
      providerSuffix: '?provider=primeintellect',
    });

    expect(runtime.getModel()).toBe('Qwen/Qwen4-35B-A3B');
    
    // The provider suffix should be applied internally when making requests
    const request: CompletionRequest = {
      messages: [{ role: 'user', content: 'test' }],
    };

    const response = await runtime.complete(request);
    expect(response.content).toBeDefined();
  });

  it('should prepare messages for caching optimization', async () => {
    const runtime = new BotyRuntime({
      baseUrl,
      apiKey: 'test-key',
      model: 'test-model',
    });

    const request: CompletionRequest = {
      messages: [
        { role: 'system', content: 'A'.repeat(1000) }, // Stable (long)
        { role: 'user', content: 'short query' }, // Volatile (short)
        { role: 'system', content: 'B'.repeat(1000) }, // Stable (long)
      ],
    };

    const response = await runtime.complete(request);
    
    // Should succeed - message ordering happens internally
    expect(response.content).toBeDefined();
  });

  it('should extract cache info from response', async () => {
    const runtime = new BotyRuntime({
      baseUrl,
      apiKey: 'test-key',
      model: 'test-model',
    });

    const request: CompletionRequest = {
      messages: [{ role: 'user', content: 'test' }],
    };

    const response = await runtime.complete(request);
    
    expect(response.cacheInfo).toBeDefined();
    expect(response.cacheInfo?.cacheHit).toBe(true); // 5 cached tokens in fixture
  });
});
