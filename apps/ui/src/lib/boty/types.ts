export interface TokenDeltaEvent {
  type: 'token_delta';
  turn: number;
  delta: string;
}

export interface ToolStartEvent {
  type: 'tool_start';
  turn: number;
  call_id: string;
  tool: string;
  command: string;
  timeout_s: number;
}

export interface ToolOutputEvent {
  type: 'tool_output';
  turn: number;
  call_id: string;
  stream: string;
  chunk: string;
}

export interface ToolEndEvent {
  type: 'tool_end';
  turn: number;
  call_id: string;
  exit_code: number | null;
  timed_out: boolean;
  cancelled: boolean;
  truncated: boolean;
  output_path: string | null;
  duration_ms: number;
}

export interface MeterEvent {
  type: 'meter';
  turn: number;
  context_tokens: number;
  context_window: number | null;
  input_tokens: number;
  cached_tokens: number;
  output_tokens: number;
  cost_usd: number;
  elapsed_s: number;
  line: string;
}

export interface TranscriptEditedEvent {
  type: 'transcript_edited';
  turn: number;
  previous_sha256: string;
  new_sha256: string;
  message_count: number;
  reverted: boolean;
  reason: string | null;
}

export interface DoneEvent {
  type: 'done';
  stop_reason: string;
  turns: number;
  total_cost_usd: number;
  result_path: string | null;
  /** 32-char lowercase hex Cloud Trace id for this kernel run, when tracing is on. */
  trace_id?: string | null;
}

export interface ErrorEvent {
  type: 'error';
  message: string;
}

export type KernelEvent =
  | TokenDeltaEvent
  | ToolStartEvent
  | ToolOutputEvent
  | ToolEndEvent
  | MeterEvent
  | TranscriptEditedEvent
  | DoneEvent
  | ErrorEvent;

export const KERNEL_EVENT_TYPES = [
  'token_delta',
  'tool_start',
  'tool_output',
  'tool_end',
  'meter',
  'transcript_edited',
  'done',
  'error',
] as const;

export type KernelEventType = (typeof KERNEL_EVENT_TYPES)[number];

export interface CreateSessionResponse {
  session_id: string;
  ticket: string;
  stream_url: string;
  expires_at_ms: number;
}

export interface ActionResponse {
  status: string;
  session_id: string;
}

export type ProxyErrorCode =
  | 'NOT_CONFIGURED'
  | 'AUTH_FAILED'
  | 'BAD_REQUEST'
  | 'UNAUTHORIZED'
  | 'UPSTREAM_ERROR'
  | 'UNREACHABLE';

export interface ProxyErrorPayload {
  error: string;
  code: ProxyErrorCode;
  upstreamStatus?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asBoolean(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

function asNullableString(value: unknown): string | null | undefined {
  if (value === null || value === undefined) return null;
  return typeof value === 'string' ? value : undefined;
}

function asNullableNumber(value: unknown): number | null | undefined {
  if (value === null || value === undefined) return null;
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function parseKernelEvent(rawJson: string): KernelEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const type = asString(parsed.type);

  switch (type) {
    case 'token_delta': {
      const turn = asNumber(parsed.turn);
      const delta = asString(parsed.delta);
      if (turn === null || delta === null) return null;
      return { type, turn, delta };
    }
    case 'tool_start': {
      const turn = asNumber(parsed.turn);
      const call_id = asString(parsed.call_id);
      const tool = asString(parsed.tool);
      const command = asString(parsed.command);
      const timeout_s = asNumber(parsed.timeout_s);
      if (turn === null || call_id === null || tool === null || command === null || timeout_s === null) {
        return null;
      }
      return { type, turn, call_id, tool, command, timeout_s };
    }
    case 'tool_output': {
      const turn = asNumber(parsed.turn);
      const call_id = asString(parsed.call_id);
      const stream = asString(parsed.stream);
      const chunk = asString(parsed.chunk);
      if (turn === null || call_id === null || stream === null || chunk === null) return null;
      return { type, turn, call_id, stream, chunk };
    }
    case 'tool_end': {
      const turn = asNumber(parsed.turn);
      const call_id = asString(parsed.call_id);
      const exit_code = asNullableNumber(parsed.exit_code);
      const timed_out = asBoolean(parsed.timed_out);
      const cancelled = asBoolean(parsed.cancelled);
      const truncated = asBoolean(parsed.truncated);
      const output_path = asNullableString(parsed.output_path);
      const duration_ms = asNumber(parsed.duration_ms);
      if (
        turn === null ||
        call_id === null ||
        exit_code === undefined ||
        timed_out === null ||
        cancelled === null ||
        truncated === null ||
        output_path === undefined ||
        duration_ms === null
      ) {
        return null;
      }
      return {
        type,
        turn,
        call_id,
        exit_code,
        timed_out,
        cancelled,
        truncated,
        output_path,
        duration_ms,
      };
    }
    case 'meter': {
      const turn = asNumber(parsed.turn);
      const context_tokens = asNumber(parsed.context_tokens);
      const context_window = asNullableNumber(parsed.context_window);
      const input_tokens = asNumber(parsed.input_tokens);
      const cached_tokens = asNumber(parsed.cached_tokens);
      const output_tokens = asNumber(parsed.output_tokens);
      const cost_usd = asNumber(parsed.cost_usd);
      const elapsed_s = asNumber(parsed.elapsed_s);
      const line = asString(parsed.line);
      if (
        turn === null ||
        context_tokens === null ||
        context_window === undefined ||
        input_tokens === null ||
        cached_tokens === null ||
        output_tokens === null ||
        cost_usd === null ||
        elapsed_s === null ||
        line === null
      ) {
        return null;
      }
      return {
        type,
        turn,
        context_tokens,
        context_window,
        input_tokens,
        cached_tokens,
        output_tokens,
        cost_usd,
        elapsed_s,
        line,
      };
    }
    case 'transcript_edited': {
      const turn = asNumber(parsed.turn);
      const previous_sha256 = asString(parsed.previous_sha256);
      const new_sha256 = asString(parsed.new_sha256);
      const message_count = asNumber(parsed.message_count);
      const reverted = asBoolean(parsed.reverted);
      const reason = asNullableString(parsed.reason);
      if (
        turn === null ||
        previous_sha256 === null ||
        new_sha256 === null ||
        message_count === null ||
        reverted === null ||
        reason === undefined
      ) {
        return null;
      }
      return {
        type,
        turn,
        previous_sha256,
        new_sha256,
        message_count,
        reverted,
        reason,
      };
    }
    case 'done': {
      const stop_reason = asString(parsed.stop_reason);
      const turns = asNumber(parsed.turns);
      const total_cost_usd = asNumber(parsed.total_cost_usd);
      const result_path = asNullableString(parsed.result_path);
      const trace_id = asNullableString(parsed.trace_id);
      if (
        stop_reason === null ||
        turns === null ||
        total_cost_usd === null ||
        result_path === undefined ||
        trace_id === undefined
      ) {
        return null;
      }
      return {
        type,
        stop_reason,
        turns,
        total_cost_usd,
        result_path,
        ...(trace_id !== null ? { trace_id } : {}),
      };
    }
    case 'error': {
      const message = asString(parsed.message);
      if (message === null) return null;
      return { type, message };
    }
    default:
      return null;
  }
}
