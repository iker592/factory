import type { KernelEvent, MeterEvent } from './types';

export type SessionStatus =
  | 'idle'
  | 'connecting'
  | 'streaming'
  | 'cancelling'
  | 'done'
  | 'error';

export type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'error';

export type ToolStatus = 'running' | 'completed' | 'failed' | 'timed_out' | 'cancelled';

export interface UserConversationItem {
  kind: 'user';
  id: string;
  content: string;
  createdAtMs: number;
}

export interface AssistantConversationItem {
  kind: 'assistant';
  id: string;
  turn: number;
  text: string;
}

export interface ToolConversationItem {
  kind: 'tool';
  id: string;
  turn: number;
  callId: string;
  tool: string;
  command: string;
  timeoutS: number;
  stdout: string;
  stderr: string;
  status: ToolStatus;
  exitCode: number | null;
  timedOut: boolean;
  cancelled: boolean;
  truncated: boolean;
  outputPath: string | null;
  durationMs: number | null;
}

export interface SystemConversationItem {
  kind: 'system';
  id: string;
  level: 'info' | 'error';
  text: string;
}

export type ConversationItem =
  | UserConversationItem
  | AssistantConversationItem
  | ToolConversationItem
  | SystemConversationItem;

export interface MeterSnapshot {
  turn: number;
  contextTokens: number;
  contextWindow: number | null;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  costUsd: number;
  elapsedS: number;
  line: string;
}

export interface TranscriptEditRecord {
  id: string;
  turn: number;
  previousSha256: string;
  newSha256: string;
  messageCount: number;
  reverted: boolean;
  reason: string | null;
  receivedAtMs: number;
}

export interface RawEventRecord {
  seq: number;
  receivedAtMs: number;
  event: KernelEvent;
}

export interface DoneSnapshot {
  stopReason: string;
  turns: number;
  totalCostUsd: number;
  resultPath: string | null;
  /** 32-char lowercase hex Cloud Trace id for this kernel run, when present. */
  traceId?: string;
}

export interface BotySessionState {
  id: string;
  title: string;
  isDefaultTitle: boolean;
  ticket: string;
  streamUrl: string;
  expiresAtMs: number;
  createdAtMs: number;
  status: SessionStatus;
  connectionState: ConnectionState;
  ticketExpired: boolean;
  items: ConversationItem[];
  meter: MeterSnapshot | null;
  doneInfo: DoneSnapshot | null;
  lastError: string | null;
  transcriptEdits: TranscriptEditRecord[];
  rawEvents: RawEventRecord[];
  receivedKernelEventCount: number;
  nextEventSeq: number;
}

export interface BotyConsoleState {
  sessionOrder: string[];
  sessions: Record<string, BotySessionState>;
  activeSessionId: string | null;
  sessionCounter: number;
}

export type BotyAction =
  | {
      type: 'CREATE_SESSION';
      sessionId: string;
      ticket: string;
      streamUrl: string;
      expiresAtMs: number;
      nowMs?: number;
    }
  | { type: 'SELECT_SESSION'; sessionId: string }
  | { type: 'CLOSE_SESSION'; sessionId: string }
  | {
      type: 'SET_CONNECTION_STATE';
      sessionId: string;
      connectionState: ConnectionState;
      ticketExpired?: boolean;
    }
  | { type: 'SUBMIT_PROMPT'; sessionId: string; content: string; nowMs?: number }
  | { type: 'CANCEL_REQUESTED'; sessionId: string }
  | { type: 'SESSION_ERROR'; sessionId: string; message: string }
  | { type: 'KERNEL_EVENT'; sessionId: string; event: KernelEvent; nowMs?: number };

const MAX_RAW_EVENTS = 500;

export const initialBotyConsoleState: BotyConsoleState = {
  sessionOrder: [],
  sessions: {},
  activeSessionId: null,
  sessionCounter: 0,
};

function toMeterSnapshot(event: MeterEvent): MeterSnapshot {
  return {
    turn: event.turn,
    contextTokens: event.context_tokens,
    contextWindow: event.context_window,
    inputTokens: event.input_tokens,
    cachedTokens: event.cached_tokens,
    outputTokens: event.output_tokens,
    costUsd: event.cost_usd,
    elapsedS: event.elapsed_s,
    line: event.line,
  };
}

function deriveTitle(prompt: string): string {
  const singleLine = prompt.trim().replace(/\s+/g, ' ');
  if (singleLine.length <= 40) return singleLine;
  return `${singleLine.slice(0, 39)}…`;
}

function updateSession(
  state: BotyConsoleState,
  sessionId: string,
  updater: (session: BotySessionState) => BotySessionState,
): BotyConsoleState {
  const existing = state.sessions[sessionId];
  if (!existing) return state;
  const updated = updater(existing);
  if (updated === existing) return state;
  return {
    ...state,
    sessions: {
      ...state.sessions,
      [sessionId]: updated,
    },
  };
}

function appendRawEvent(
  rawEvents: RawEventRecord[],
  seq: number,
  event: KernelEvent,
  nowMs: number,
): RawEventRecord[] {
  const next = [...rawEvents, { seq, receivedAtMs: nowMs, event }];
  return next.length > MAX_RAW_EVENTS ? next.slice(next.length - MAX_RAW_EVENTS) : next;
}

function applyKernelEvent(
  session: BotySessionState,
  event: KernelEvent,
  nowMs: number,
): BotySessionState {
  const seq = session.nextEventSeq;
  const rawEvents = appendRawEvent(session.rawEvents, seq, event, nowMs);
  const base: BotySessionState = {
    ...session,
    rawEvents,
    receivedKernelEventCount: session.receivedKernelEventCount + 1,
    nextEventSeq: seq + 1,
  };

  switch (event.type) {
    case 'token_delta': {
      const items = [...base.items];
      const last = items[items.length - 1];
      if (last && last.kind === 'assistant' && last.turn === event.turn) {
        items[items.length - 1] = {
          ...last,
          text: last.text + event.delta,
        };
      } else {
        items.push({
          kind: 'assistant',
          id: `assistant-${seq}`,
          turn: event.turn,
          text: event.delta,
        });
      }
      return {
        ...base,
        status: base.status === 'cancelling' ? 'cancelling' : 'streaming',
        items,
      };
    }

    case 'tool_start': {
      const existingIndex = base.items.findIndex(
        item => item.kind === 'tool' && item.callId === event.call_id,
      );
      if (existingIndex !== -1) {
        return {
          ...base,
          status: base.status === 'cancelling' ? 'cancelling' : 'streaming',
        };
      }
      const toolItem: ToolConversationItem = {
        kind: 'tool',
        id: `tool-${event.call_id}`,
        turn: event.turn,
        callId: event.call_id,
        tool: event.tool,
        command: event.command,
        timeoutS: event.timeout_s,
        stdout: '',
        stderr: '',
        status: 'running',
        exitCode: null,
        timedOut: false,
        cancelled: false,
        truncated: false,
        outputPath: null,
        durationMs: null,
      };
      return {
        ...base,
        status: base.status === 'cancelling' ? 'cancelling' : 'streaming',
        items: [...base.items, toolItem],
      };
    }

    case 'tool_output': {
      const items = base.items.map(item => {
        if (item.kind !== 'tool' || item.callId !== event.call_id) return item;
        if (event.stream === 'stderr') {
          return { ...item, stderr: item.stderr + event.chunk };
        }
        return { ...item, stdout: item.stdout + event.chunk };
      });
      return {
        ...base,
        items,
      };
    }

    case 'tool_end': {
      const toolStatus: ToolStatus = event.cancelled
        ? 'cancelled'
        : event.timed_out
          ? 'timed_out'
          : event.exit_code === 0
            ? 'completed'
            : 'failed';
      const items = base.items.map(item => {
        if (item.kind !== 'tool' || item.callId !== event.call_id) return item;
        return {
          ...item,
          status: toolStatus,
          exitCode: event.exit_code,
          timedOut: event.timed_out,
          cancelled: event.cancelled,
          truncated: event.truncated,
          outputPath: event.output_path,
          durationMs: event.duration_ms,
        };
      });
      return {
        ...base,
        items,
      };
    }

    case 'meter': {
      return {
        ...base,
        meter: toMeterSnapshot(event),
      };
    }

    case 'transcript_edited': {
      const record: TranscriptEditRecord = {
        id: `edit-${seq}`,
        turn: event.turn,
        previousSha256: event.previous_sha256,
        newSha256: event.new_sha256,
        messageCount: event.message_count,
        reverted: event.reverted,
        reason: event.reason,
        receivedAtMs: nowMs,
      };
      return {
        ...base,
        transcriptEdits: [...base.transcriptEdits, record],
      };
    }

    case 'done': {
      return {
        ...base,
        status: 'done',
        doneInfo: {
          stopReason: event.stop_reason,
          turns: event.turns,
          totalCostUsd: event.total_cost_usd,
          resultPath: event.result_path,
          ...(typeof event.trace_id === 'string' && event.trace_id.length > 0
            ? { traceId: event.trace_id }
            : {}),
        },
      };
    }

    case 'error': {
      const errorItem: SystemConversationItem = {
        kind: 'system',
        id: `error-${seq}`,
        level: 'error',
        text: event.message,
      };
      return {
        ...base,
        status: 'error',
        lastError: event.message,
        items: [...base.items, errorItem],
      };
    }
  }
}

export function botyConsoleReducer(
  state: BotyConsoleState,
  action: BotyAction,
): BotyConsoleState {
  switch (action.type) {
    case 'CREATE_SESSION': {
      const nextCounter = state.sessionCounter + 1;
      const nowMs = action.nowMs ?? Date.now();
      const session: BotySessionState = {
        id: action.sessionId,
        title: `Session ${nextCounter}`,
        isDefaultTitle: true,
        ticket: action.ticket,
        streamUrl: action.streamUrl,
        expiresAtMs: action.expiresAtMs,
        createdAtMs: nowMs,
        status: 'connecting',
        connectionState: 'connecting',
        ticketExpired: false,
        items: [],
        meter: null,
        doneInfo: null,
        lastError: null,
        transcriptEdits: [],
        rawEvents: [],
        receivedKernelEventCount: 0,
        nextEventSeq: 1,
      };
      return {
        sessionOrder: [action.sessionId, ...state.sessionOrder],
        sessions: {
          ...state.sessions,
          [action.sessionId]: session,
        },
        activeSessionId: action.sessionId,
        sessionCounter: nextCounter,
      };
    }

    case 'SELECT_SESSION': {
      if (!state.sessions[action.sessionId]) return state;
      return {
        ...state,
        activeSessionId: action.sessionId,
      };
    }

    case 'CLOSE_SESSION': {
      if (!state.sessions[action.sessionId]) return state;
      const sessionOrder = state.sessionOrder.filter(id => id !== action.sessionId);
      const sessions = { ...state.sessions };
      delete sessions[action.sessionId];
      const activeSessionId = state.activeSessionId === action.sessionId
        ? (sessionOrder[0] ?? null)
        : state.activeSessionId;
      return {
        ...state,
        sessionOrder,
        sessions,
        activeSessionId,
      };
    }

    case 'SET_CONNECTION_STATE': {
      return updateSession(state, action.sessionId, session => {
        let nextStatus = session.status;
        if (action.connectionState === 'connected' && session.status === 'connecting') {
          nextStatus = 'idle';
        }
        return {
          ...session,
          connectionState: action.connectionState,
          ticketExpired: action.ticketExpired ?? session.ticketExpired,
          status: nextStatus,
        };
      });
    }

    case 'SUBMIT_PROMPT': {
      const nowMs = action.nowMs ?? Date.now();
      return updateSession(state, action.sessionId, session => {
        const userItem: UserConversationItem = {
          kind: 'user',
          id: `user-${session.nextEventSeq}-${nowMs}`,
          content: action.content,
          createdAtMs: nowMs,
        };
        return {
          ...session,
          title: session.isDefaultTitle ? deriveTitle(action.content) : session.title,
          isDefaultTitle: false,
          status: 'streaming',
          lastError: null,
          doneInfo: null,
          items: [...session.items, userItem],
          nextEventSeq: session.nextEventSeq + 1,
        };
      });
    }

    case 'CANCEL_REQUESTED': {
      return updateSession(state, action.sessionId, session => ({
        ...session,
        status: session.status === 'streaming' ? 'cancelling' : session.status,
      }));
    }

    case 'SESSION_ERROR': {
      return updateSession(state, action.sessionId, session => {
        const errorItem: SystemConversationItem = {
          kind: 'system',
          id: `sys-err-${session.nextEventSeq}`,
          level: 'error',
          text: action.message,
        };
        return {
          ...session,
          status: 'error',
          lastError: action.message,
          items: [...session.items, errorItem],
          nextEventSeq: session.nextEventSeq + 1,
        };
      });
    }

    case 'KERNEL_EVENT': {
      const nowMs = action.nowMs ?? Date.now();
      return updateSession(state, action.sessionId, session =>
        applyKernelEvent(session, action.event, nowMs),
      );
    }
  }
}
