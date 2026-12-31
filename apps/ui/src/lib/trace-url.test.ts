import { describe, expect, it } from 'vitest';
import { buildTraceExplorerUrl, DEFAULT_TRACE_PROJECT_ID } from './trace-url';
import { botyConsoleReducer, initialBotyConsoleState } from './boty/session-reducer';
import { parseKernelEvent } from './boty/types';

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';

describe('buildTraceExplorerUrl', () => {
  it('builds a Cloud Trace Explorer URL with the given project', () => {
    expect(buildTraceExplorerUrl(TRACE_ID, 'my-project')).toBe(
      `https://console.cloud.google.com/traces/explorer?project=my-project&tid=${TRACE_ID}`,
    );
  });

  it('defaults the project to GCP_PROJECT_ID or iker-factory', () => {
    const original = process.env.GCP_PROJECT_ID;
    try {
      delete process.env.GCP_PROJECT_ID;
      expect(buildTraceExplorerUrl(TRACE_ID)).toBe(
        `https://console.cloud.google.com/traces/explorer?project=${DEFAULT_TRACE_PROJECT_ID}&tid=${TRACE_ID}`,
      );
      process.env.GCP_PROJECT_ID = 'env-project';
      expect(buildTraceExplorerUrl(TRACE_ID)).toContain('project=env-project');
    } finally {
      if (original === undefined) delete process.env.GCP_PROJECT_ID;
      else process.env.GCP_PROJECT_ID = original;
    }
  });

  it('url-encodes the project and trace id', () => {
    expect(buildTraceExplorerUrl('a b/c', 'p q')).toBe(
      'https://console.cloud.google.com/traces/explorer?project=p%20q&tid=a%20b%2Fc',
    );
  });
});

describe('session-reducer trace_id handling', () => {
  it('parses trace_id on done events and stores it on doneInfo', () => {
    const parsed = parseKernelEvent(
      JSON.stringify({
        type: 'done',
        stop_reason: 'completed',
        turns: 3,
        total_cost_usd: 0.02,
        result_path: null,
        trace_id: TRACE_ID,
      }),
    );
    expect(parsed).toEqual({
      type: 'done',
      stop_reason: 'completed',
      turns: 3,
      total_cost_usd: 0.02,
      result_path: null,
      trace_id: TRACE_ID,
    });

    const state = botyConsoleReducer(
      botyConsoleReducer(initialBotyConsoleState, {
        type: 'CREATE_SESSION',
        sessionId: 's1',
        ticket: 't1',
        streamUrl: '/api/boty/sessions/s1/stream?ticket=t1',
        expiresAtMs: 1000,
        nowMs: 10,
      }),
      {
        type: 'KERNEL_EVENT',
        sessionId: 's1',
        event: {
          type: 'done',
          stop_reason: 'completed',
          turns: 3,
          total_cost_usd: 0.02,
          result_path: null,
          trace_id: TRACE_ID,
        },
        nowMs: 20,
      },
    );
    expect(state.sessions.s1?.doneInfo).toEqual({
      stopReason: 'completed',
      turns: 3,
      totalCostUsd: 0.02,
      resultPath: null,
      traceId: TRACE_ID,
    });
  });

  it('omits traceId when the done event has no trace_id', () => {
    const state = botyConsoleReducer(
      botyConsoleReducer(initialBotyConsoleState, {
        type: 'CREATE_SESSION',
        sessionId: 's1',
        ticket: 't1',
        streamUrl: '/api/boty/sessions/s1/stream?ticket=t1',
        expiresAtMs: 1000,
        nowMs: 10,
      }),
      {
        type: 'KERNEL_EVENT',
        sessionId: 's1',
        event: {
          type: 'done',
          stop_reason: 'cancelled',
          turns: 1,
          total_cost_usd: 0,
          result_path: null,
        },
        nowMs: 20,
      },
    );
    expect(state.sessions.s1?.doneInfo).toEqual({
      stopReason: 'cancelled',
      turns: 1,
      totalCostUsd: 0,
      resultPath: null,
    });
  });
});
