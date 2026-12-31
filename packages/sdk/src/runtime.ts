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

export interface RuntimeUsage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens?: number;
  totalTokens: number;
  /** Cost reported by the HF router, when present, next to the computed cost. */
  hfCostUsd?: number;
  /**
   * Cost already settled per call at max(billed, computed) by the runtime
   * (e.g. a GKE pod with mixed billed/unbilled calls). When present it is the
   * cost to settle, not a re-derivation from the pod totals.
   */
  costUsd?: number;
  /** Where `costUsd` came from. */
  costSource?: 'hf_billed' | 'computed';
  /** cached input tokens / total input tokens. */
  cacheHitRate?: number;
}

export interface RuntimeCallErrorOptions {
  /** Known token usage incurred before the call failed. */
  usage?: RuntimeUsage;
  /** True when the call may have run model turns but usage could not be determined. */
  usageUnknown?: boolean;
  /** Short machine-readable reason when usageUnknown is true. */
  usageUnknownReason?: string;
  /**
   * The node budget (ms) that expired, when this error is a DAG node budget
   * timeout. Runtimes report this real budget instead of their own default.
   */
  budgetMs?: number;
  /** Optional underlying error cause. */
  cause?: unknown;
}

/**
 * Typed error thrown by a Runtime when a call fails after potentially
 * incurring model spend, so DagExecutor can settle known usage or keep
 * unknown-usage reservations counted against the monthly cap.
 */
export class RuntimeCallError extends Error {
  readonly usage?: RuntimeUsage;
  readonly usageUnknown: boolean;
  readonly usageUnknownReason?: string;
  readonly budgetMs?: number;

  constructor(message: string, options: RuntimeCallErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'RuntimeCallError';
    if (options.usage !== undefined) this.usage = options.usage;
    this.usageUnknown = options.usageUnknown ?? false;
    if (options.usageUnknownReason !== undefined) {
      this.usageUnknownReason = options.usageUnknownReason;
    }
    if (options.budgetMs !== undefined) this.budgetMs = options.budgetMs;
  }
}

export interface CompletionResponse {
  content: string;
  usage: RuntimeUsage;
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
  /** Spend-ledger call id for this call (set by DagExecutor). */
  callId?: string;
  /**
   * Aborted when the DAG node's budget expires. A runtime that owns remote
   * work (e.g. a GKE Job) must stop polling, clean up and return the usage it
   * could parse instead of leaving an orphan behind.
   */
  signal?: AbortSignal;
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
