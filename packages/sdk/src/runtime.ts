/**
 * Shared runtime interface - any swarm role can run on either runtime by config
 */

export interface RuntimeMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface StreamEvent {
  type: 'token' | 'tool_call' | 'check_result' | 'usage' | 'error';
  timestamp: number;
  data: unknown;
}

export interface TokenEvent {
  type: 'token';
  timestamp: number;
  data: {
    token: string;
    index: number;
  };
}

export interface ToolCallEvent {
  type: 'tool_call';
  timestamp: number;
  data: {
    name: string;
    arguments: Record<string, unknown>;
    id: string;
  };
}

export interface CheckResultEvent {
  type: 'check_result';
  timestamp: number;
  data: {
    passed: boolean;
    output: string;
  };
}

export interface UsageEvent {
  type: 'usage';
  timestamp: number;
  data: {
    promptTokens: number;
    completionTokens: number;
    cachedTokens?: number;
    totalTokens: number;
  };
}

export interface ErrorEvent {
  type: 'error';
  timestamp: number;
  data: {
    message: string;
    code?: string;
  };
}

export interface CompletionResponse {
  content: string;
  usage: {
    promptTokens: number;
    completionTokens: number;
    cachedTokens?: number;
    totalTokens: number;
  };
  cacheInfo?: {
    cacheHit: boolean;
    cacheCreated: boolean;
  };
}

export interface CompletionRequest {
  messages: RuntimeMessage[];
  temperature?: number;
  maxTokens?: number;
  stream?: boolean;
}

/**
 * Runtime interface for executing model completions with streaming support
 */
export interface Runtime {
  /**
   * Execute a completion request
   */
  complete(request: CompletionRequest): Promise<CompletionResponse>;

  /**
   * Execute a completion with streaming events
   */
  streamComplete(
    request: CompletionRequest,
    onEvent: (event: StreamEvent) => void
  ): Promise<CompletionResponse>;

  /**
   * Get the runtime name for logging
   */
  getName(): string;

  /**
   * Get the model identifier
   */
  getModel(): string;
}
