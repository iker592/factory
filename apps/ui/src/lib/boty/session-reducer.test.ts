import { describe, expect, it } from 'vitest';
import {
  botyConsoleReducer,
  initialBotyConsoleState,
  type BotyAction,
  type BotyConsoleState,
} from './session-reducer';
import { parseKernelEvent } from './types';

function reduce(actions: BotyAction[], initial: BotyConsoleState = initialBotyConsoleState): BotyConsoleState {
  return actions.reduce(botyConsoleReducer, initial);
}

describe('parseKernelEvent', () => {
  it('parses valid kernel events and rejects malformed payloads', () => {
    expect(
      parseKernelEvent(JSON.stringify({ type: 'token_delta', turn: 1, delta: 'hello' })),
    ).toEqual({ type: 'token_delta', turn: 1, delta: 'hello' });

    expect(
      parseKernelEvent(
        JSON.stringify({
          type: 'tool_end',
          turn: 2,
          call_id: 'call-1',
          exit_code: 0,
          timed_out: false,
          cancelled: false,
          truncated: false,
          output_path: null,
          duration_ms: 42,
        }),
      ),
    ).toMatchObject({ type: 'tool_end', call_id: 'call-1', duration_ms: 42 });

    expect(parseKernelEvent('not json')).toBeNull();
    expect(parseKernelEvent(JSON.stringify({ type: 'unknown' }))).toBeNull();
    expect(parseKernelEvent(JSON.stringify({ type: 'token_delta', turn: 'bad', delta: 'x' }))).toBeNull();
  });
});

describe('botyConsoleReducer', () => {
  it('manages multiple sessions independently and switches/closes cleanly', () => {
    const state = reduce([
      {
        type: 'CREATE_SESSION',
        sessionId: 's1',
        ticket: 't1',
        streamUrl: '/api/boty/sessions/s1/stream?ticket=t1',
        expiresAtMs: 1000,
        nowMs: 100,
      },
      {
        type: 'CREATE_SESSION',
        sessionId: 's2',
        ticket: 't2',
        streamUrl: '/api/boty/sessions/s2/stream?ticket=t2',
        expiresAtMs: 2000,
        nowMs: 200,
      },
      {
        type: 'KERNEL_EVENT',
        sessionId: 's1',
        event: { type: 'token_delta', turn: 1, delta: 'from s1' },
        nowMs: 250,
      },
    ]);

    expect(state.sessionOrder).toEqual(['s2', 's1']);
    expect(state.activeSessionId).toBe('s2');
    expect(state.sessions.s1?.items).toHaveLength(1);
    expect(state.sessions.s2?.items).toHaveLength(0);

    const switched = botyConsoleReducer(state, { type: 'SELECT_SESSION', sessionId: 's1' });
    expect(switched.activeSessionId).toBe('s1');

    const closed = botyConsoleReducer(switched, { type: 'CLOSE_SESSION', sessionId: 's1' });
    expect(closed.sessionOrder).toEqual(['s2']);
    expect(closed.activeSessionId).toBe('s2');
    expect(closed.sessions.s1).toBeUndefined();
  });

  it('streams token_delta into contiguous assistant bubbles per turn', () => {
    const state = reduce([
      {
        type: 'CREATE_SESSION',
        sessionId: 's1',
        ticket: 't1',
        streamUrl: '/api/boty/sessions/s1/stream?ticket=t1',
        expiresAtMs: 1000,
      },
      { type: 'SET_CONNECTION_STATE', sessionId: 's1', connectionState: 'connected' },
      { type: 'SUBMIT_PROMPT', sessionId: 's1', content: 'Inspect repo status', nowMs: 10 },
      { type: 'KERNEL_EVENT', sessionId: 's1', event: { type: 'token_delta', turn: 1, delta: 'Hello ' }, nowMs: 20 },
      { type: 'KERNEL_EVENT', sessionId: 's1', event: { type: 'token_delta', turn: 1, delta: 'world!' }, nowMs: 30 },
      { type: 'KERNEL_EVENT', sessionId: 's1', event: { type: 'token_delta', turn: 2, delta: 'Next turn.' }, nowMs: 40 },
    ]);

    const session = state.sessions.s1;
    expect(session?.title).toBe('Inspect repo status');
    expect(session?.status).toBe('streaming');
    expect(session?.items).toHaveLength(3);
    expect(session?.items[1]).toMatchObject({ kind: 'assistant', turn: 1, text: 'Hello world!' });
    expect(session?.items[2]).toMatchObject({ kind: 'assistant', turn: 2, text: 'Next turn.' });
  });

  it('tracks tool_start, tool_output (stdout & stderr), and tool_end lifecycle', () => {
    const state = reduce([
      {
        type: 'CREATE_SESSION',
        sessionId: 's1',
        ticket: 't1',
        streamUrl: '/api/boty/sessions/s1/stream?ticket=t1',
        expiresAtMs: 1000,
      },
      {
        type: 'KERNEL_EVENT',
        sessionId: 's1',
        event: {
          type: 'tool_start',
          turn: 1,
          call_id: 'c1',
          tool: 'bash',
          command: 'ls -la',
          timeout_s: 30,
        },
      },
      {
        type: 'KERNEL_EVENT',
        sessionId: 's1',
        event: { type: 'tool_output', turn: 1, call_id: 'c1', stream: 'stdout', chunk: 'README.md\n' },
      },
      {
        type: 'KERNEL_EVENT',
        sessionId: 's1',
        event: { type: 'tool_output', turn: 1, call_id: 'c1', stream: 'stderr', chunk: 'warn: minor\n' },
      },
      {
        type: 'KERNEL_EVENT',
        sessionId: 's1',
        event: {
          type: 'tool_end',
          turn: 1,
          call_id: 'c1',
          exit_code: 0,
          timed_out: false,
          cancelled: false,
          truncated: true,
          output_path: '/sessions/s1/out.txt',
          duration_ms: 145,
        },
      },
    ]);

    const item = state.sessions.s1?.items[0];
    expect(item).toMatchObject({
      kind: 'tool',
      callId: 'c1',
      command: 'ls -la',
      stdout: 'README.md\n',
      stderr: 'warn: minor\n',
      status: 'completed',
      exitCode: 0,
      truncated: true,
      outputPath: '/sessions/s1/out.txt',
      durationMs: 145,
    });
  });

  it('handles meter, transcript_edited, done, cancel, and error events', () => {
    const state = reduce([
      {
        type: 'CREATE_SESSION',
        sessionId: 's1',
        ticket: 't1',
        streamUrl: '/api/boty/sessions/s1/stream?ticket=t1',
        expiresAtMs: 1000,
      },
      { type: 'SUBMIT_PROMPT', sessionId: 's1', content: 'run check', nowMs: 100 },
      {
        type: 'KERNEL_EVENT',
        sessionId: 's1',
        event: {
          type: 'meter',
          turn: 2,
          context_tokens: 4200,
          context_window: 128000,
          input_tokens: 8000,
          cached_tokens: 2000,
          output_tokens: 550,
          cost_usd: 0.0123,
          elapsed_s: 4.5,
          line: 'turn=2 ctx=4200 cost=$0.0123',
        },
        nowMs: 200,
      },
      {
        type: 'KERNEL_EVENT',
        sessionId: 's1',
        event: {
          type: 'transcript_edited',
          turn: 2,
          previous_sha256: 'aaaa11112222',
          new_sha256: 'bbbb33334444',
          message_count: 6,
          reverted: false,
          reason: 'compacted tool output',
        },
        nowMs: 210,
      },
      { type: 'CANCEL_REQUESTED', sessionId: 's1' },
      {
        type: 'KERNEL_EVENT',
        sessionId: 's1',
        event: {
          type: 'done',
          stop_reason: 'cancelled',
          turns: 2,
          total_cost_usd: 0.0123,
          result_path: null,
        },
        nowMs: 300,
      },
    ]);

    const session = state.sessions.s1;
    expect(session?.status).toBe('done');
    expect(session?.meter).toEqual({
      turn: 2,
      contextTokens: 4200,
      contextWindow: 128000,
      inputTokens: 8000,
      cachedTokens: 2000,
      outputTokens: 550,
      costUsd: 0.0123,
      elapsedS: 4.5,
      line: 'turn=2 ctx=4200 cost=$0.0123',
    });
    expect(session?.transcriptEdits).toHaveLength(1);
    expect(session?.transcriptEdits[0]).toMatchObject({
      turn: 2,
      messageCount: 6,
      reverted: false,
      reason: 'compacted tool output',
    });
    expect(session?.doneInfo).toEqual({
      stopReason: 'cancelled',
      turns: 2,
      totalCostUsd: 0.0123,
      resultPath: null,
    });
    expect(session?.rawEvents).toHaveLength(3);

    const errored = botyConsoleReducer(state, {
      type: 'KERNEL_EVENT',
      sessionId: 's1',
      event: { type: 'error', message: 'model rate limit exceeded' },
      nowMs: 400,
    });
    expect(errored.sessions.s1?.status).toBe('error');
    expect(errored.sessions.s1?.lastError).toBe('model rate limit exceeded');
    expect(errored.sessions.s1?.items.at(-1)).toMatchObject({
      kind: 'system',
      level: 'error',
      text: 'model rate limit exceeded',
    });
  });
});
