'use client';

import {
  useCallback,
  useEffect,
  useReducer,
  useRef,
  useState,
  type FormEvent,
  type JSX,
  type KeyboardEvent,
} from 'react';
import {
  botyConsoleReducer,
  initialBotyConsoleState,
  type BotySessionState,
  type SessionStatus,
} from '@/lib/boty/session-reducer';
import {
  KERNEL_EVENT_TYPES,
  parseKernelEvent,
  type CreateSessionResponse,
  type ProxyErrorPayload,
} from '@/lib/boty/types';
import { buildTraceExplorerUrl } from '@/lib/trace-url';
import { EventDrawer } from './event-drawer';
import { MeterBar } from './meter-bar';
import { ToolCard } from './tool-card';

function statusBadgeClasses(status: SessionStatus): string {
  switch (status) {
    case 'streaming':
      return 'bg-sky-100 text-sky-800';
    case 'cancelling':
      return 'bg-amber-100 text-amber-800';
    case 'connecting':
      return 'bg-slate-100 text-slate-700';
    case 'done':
      return 'bg-emerald-100 text-emerald-800';
    case 'error':
      return 'bg-rose-100 text-rose-800';
    case 'idle':
      return 'bg-slate-100 text-slate-600';
  }
}

async function readErrorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const data = (await response.json()) as Partial<ProxyErrorPayload>;
    if (typeof data.error === 'string' && data.error.trim()) {
      return data.error;
    }
  } catch {
    // Non-JSON error
  }
  return `${fallback} (HTTP ${response.status})`;
}

export function BotyConsole({
  gatewayConfigured,
}: {
  gatewayConfigured: boolean;
}): JSX.Element {
  const [state, dispatch] = useReducer(botyConsoleReducer, initialBotyConsoleState);
  const [prompt, setPrompt] = useState('');
  const [creatingSession, setCreatingSession] = useState(false);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);

  const eventSourcesRef = useRef<Map<string, EventSource>>(new Map());
  const receivedCountsRef = useRef<Map<string, number>>(new Map());
  const timelineEndRef = useRef<HTMLDivElement | null>(null);

  const activeSession: BotySessionState | null = state.activeSessionId
    ? (state.sessions[state.activeSessionId] ?? null)
    : null;

  const closeStream = useCallback((sessionId: string): void => {
    const existing = eventSourcesRef.current.get(sessionId);
    if (existing) {
      existing.close();
      eventSourcesRef.current.delete(sessionId);
    }
  }, []);

  const openStream = useCallback((sessionId: string, streamUrl: string, expiresAtMs: number): void => {
    closeStream(sessionId);
    dispatch({
      type: 'SET_CONNECTION_STATE',
      sessionId,
      connectionState: 'connecting',
      ticketExpired: false,
    });

    let remainingToSkip = receivedCountsRef.current.get(sessionId) ?? 0;
    const source = new EventSource(streamUrl);
    eventSourcesRef.current.set(sessionId, source);

    source.onopen = (): void => {
      dispatch({
        type: 'SET_CONNECTION_STATE',
        sessionId,
        connectionState: 'connected',
        ticketExpired: false,
      });
    };

    source.onerror = (event: Event): void => {
      // Kernel `event: error` SSE frames are dispatched as MessageEvent with `.data`
      // on EventSource and must not tear down a healthy stream connection.
      if (event instanceof MessageEvent || ('data' in event && typeof event.data === 'string')) {
        return;
      }
      dispatch({
        type: 'SET_CONNECTION_STATE',
        sessionId,
        connectionState: 'error',
        ticketExpired: Date.now() >= expiresAtMs,
      });
      source.close();
      eventSourcesRef.current.delete(sessionId);
    };

    for (const eventType of KERNEL_EVENT_TYPES) {
      source.addEventListener(eventType, (rawEvent: Event): void => {
        const messageEvent = rawEvent as MessageEvent<string>;
        const parsed = parseKernelEvent(messageEvent.data);
        if (!parsed) return;
        if (remainingToSkip > 0) {
          remainingToSkip -= 1;
          return;
        }
        receivedCountsRef.current.set(sessionId, (receivedCountsRef.current.get(sessionId) ?? 0) + 1);
        dispatch({
          type: 'KERNEL_EVENT',
          sessionId,
          event: parsed,
        });
      });
    }
  }, [closeStream]);

  useEffect(() => {
    const sources = eventSourcesRef.current;
    return (): void => {
      for (const source of sources.values()) {
        source.close();
      }
      sources.clear();
    };
  }, []);

  useEffect(() => {
    if (activeSession?.status === 'streaming') {
      timelineEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [activeSession?.items, activeSession?.status]);

  const handleCreateSession = useCallback(async (): Promise<void> => {
    setCreatingSession(true);
    setGlobalError(null);
    try {
      const response = await fetch('/api/boty/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      if (!response.ok) {
        const message = await readErrorMessage(response, 'Failed to create Boty session');
        setGlobalError(message);
        return;
      }
      const created = (await response.json()) as CreateSessionResponse;
      dispatch({
        type: 'CREATE_SESSION',
        sessionId: created.session_id,
        ticket: created.ticket,
        streamUrl: created.stream_url,
        expiresAtMs: created.expires_at_ms,
      });
      openStream(created.session_id, created.stream_url, created.expires_at_ms);
    } catch {
      setGlobalError('Network error while creating Boty session.');
    } finally {
      setCreatingSession(false);
    }
  }, [openStream]);

  const handleCloseSession = useCallback((sessionId: string): void => {
    closeStream(sessionId);
    receivedCountsRef.current.delete(sessionId);
    dispatch({ type: 'CLOSE_SESSION', sessionId });
  }, [closeStream]);

  const submitPrompt = useCallback(async (): Promise<void> => {
    if (!activeSession) return;
    const trimmed = prompt.trim();
    if (!trimmed) return;
    if (activeSession.status === 'streaming' || activeSession.status === 'cancelling') return;

    const sessionId = activeSession.id;
    setPrompt('');
    dispatch({ type: 'SUBMIT_PROMPT', sessionId, content: trimmed });

    if (!eventSourcesRef.current.has(sessionId)) {
      if (Date.now() >= activeSession.expiresAtMs) {
        dispatch({
          type: 'SESSION_ERROR',
          sessionId,
          message: 'Stream ticket has expired. Please start a new session.',
        });
        return;
      }
      openStream(sessionId, activeSession.streamUrl, activeSession.expiresAtMs);
    }

    try {
      const response = await fetch(`/api/boty/sessions/${encodeURIComponent(sessionId)}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: trimmed }),
      });
      if (!response.ok) {
        const message = await readErrorMessage(response, 'Failed to send message');
        dispatch({ type: 'SESSION_ERROR', sessionId, message });
      }
    } catch {
      dispatch({
        type: 'SESSION_ERROR',
        sessionId,
        message: 'Network error while sending message to boty-gateway.',
      });
    }
  }, [activeSession, openStream, prompt]);

  const handleFormSubmit = useCallback((event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    void submitPrompt();
  }, [submitPrompt]);

  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      void submitPrompt();
    }
  }, [submitPrompt]);

  const handleCancel = useCallback(async (): Promise<void> => {
    if (!activeSession) return;
    const sessionId = activeSession.id;
    dispatch({ type: 'CANCEL_REQUESTED', sessionId });
    try {
      const response = await fetch(`/api/boty/sessions/${encodeURIComponent(sessionId)}/cancel`, {
        method: 'POST',
      });
      if (!response.ok) {
        const message = await readErrorMessage(response, 'Failed to cancel active turn');
        dispatch({ type: 'SESSION_ERROR', sessionId, message });
      }
    } catch {
      dispatch({
        type: 'SESSION_ERROR',
        sessionId,
        message: 'Network error while cancelling turn.',
      });
    }
  }, [activeSession]);

  const isBusy = activeSession?.status === 'streaming' || activeSession?.status === 'cancelling';

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold text-slate-900">Boty Cloud Console</h1>
          <p className="text-sm text-slate-600">
            Live multi-session streaming proxy to cloud <code>boty-gateway</code>.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void handleCreateSession()}
          disabled={creatingSession}
          className="rounded-md bg-slate-900 px-3.5 py-2 text-sm font-medium text-white hover:bg-slate-800 disabled:opacity-50"
        >
          {creatingSession ? 'Creating…' : '+ New session'}
        </button>
      </div>

      {!gatewayConfigured && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          <code>BOTY_GATEWAY_URL</code> is not configured on this <code>factory-ui</code> service.
          Set <code>BOTY_GATEWAY_URL</code> (and <code>BOTY_GATEWAY_TOKEN</code> for local dev) to
          connect to <code>boty-gateway</code>.
        </div>
      )}

      {globalError && (
        <div className="flex items-center justify-between rounded-lg border border-rose-300 bg-rose-50 px-4 py-3 text-sm text-rose-900">
          <span>{globalError}</span>
          <button
            type="button"
            onClick={() => setGlobalError(null)}
            className="ml-3 text-xs font-medium underline"
          >
            Dismiss
          </button>
        </div>
      )}

      <div className="grid min-h-[70vh] grid-cols-1 overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm md:grid-cols-[240px_1fr]">
        <aside className="flex flex-col border-b border-slate-200 bg-slate-50 md:border-r md:border-b-0">
          <div className="flex items-center justify-between border-b border-slate-200 px-3 py-2.5">
            <span className="text-xs font-semibold tracking-wide text-slate-500 uppercase">
              Sessions ({state.sessionOrder.length})
            </span>
          </div>

          {state.sessionOrder.length === 0 ? (
            <div className="p-4 text-xs text-slate-500">
              No active sessions. Click <strong>+ New session</strong> to start a Boty cloud session.
            </div>
          ) : (
            <ul className="divide-y divide-slate-200 overflow-y-auto">
              {state.sessionOrder.map(sessionId => {
                const session = state.sessions[sessionId];
                if (!session) return null;
                const isActive = sessionId === state.activeSessionId;
                return (
                  <li
                    key={sessionId}
                    className={`flex items-start justify-between gap-2 px-3 py-2.5 transition ${
                      isActive ? 'bg-white' : 'hover:bg-slate-100/70'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => dispatch({ type: 'SELECT_SESSION', sessionId })}
                      className="min-w-0 flex-1 text-left"
                    >
                      <div className="flex items-center gap-2">
                        <span className="truncate text-sm font-medium text-slate-900">
                          {session.title}
                        </span>
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px]">
                        <span className={`rounded px-1.5 py-0.5 font-mono ${statusBadgeClasses(session.status)}`}>
                          {session.status}
                        </span>
                        <span className="font-mono text-slate-400">
                          {session.id.slice(0, 8)}
                        </span>
                        {session.meter && (
                          <span className="font-mono text-slate-500">
                            ${session.meter.costUsd.toFixed(4)}
                          </span>
                        )}
                      </div>
                    </button>
                    {session.doneInfo?.traceId && (
                      <a
                        href={buildTraceExplorerUrl(session.doneInfo.traceId)}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium text-blue-800 underline hover:bg-blue-50"
                      >
                        View trace
                      </a>
                    )}
                    <button
                      type="button"
                      onClick={() => handleCloseSession(sessionId)}
                      className="rounded px-1.5 py-0.5 text-xs text-slate-400 hover:bg-slate-200 hover:text-slate-700"
                      aria-label={`Close ${session.title}`}
                    >
                      ✕
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </aside>

        <div className="flex min-w-0 flex-col lg:flex-row">
          <div className="flex min-w-0 flex-1 flex-col">
            {!activeSession ? (
              <div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
                <p className="text-sm font-medium text-slate-700">No session selected</p>
                <p className="mt-1 max-w-md text-xs text-slate-500">
                  Create a new cloud Boty session to stream assistant tokens, inspect live bash
                  executions, and track per-turn token &amp; cost meters.
                </p>
                <button
                  type="button"
                  onClick={() => void handleCreateSession()}
                  disabled={creatingSession}
                  className="mt-4 rounded-md bg-slate-900 px-3.5 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50"
                >
                  {creatingSession ? 'Creating…' : '+ New session'}
                </button>
              </div>
            ) : (
              <>
                <MeterBar
                  meter={activeSession.meter}
                  status={activeSession.status}
                  transcriptEditCount={activeSession.transcriptEdits.length}
                  rawEventCount={activeSession.rawEvents.length}
                  drawerOpen={drawerOpen}
                  onToggleDrawer={() => setDrawerOpen(prev => !prev)}
                />

                {activeSession.connectionState === 'error' && (
                  <div className="flex items-center justify-between border-b border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-900">
                    {activeSession.ticketExpired ? (
                      <>
                        <span>Stream ticket expired. Start a new session to continue streaming.</span>
                        <button
                          type="button"
                          onClick={() => void handleCreateSession()}
                          disabled={creatingSession}
                          className="rounded border border-amber-400 bg-white px-2 py-0.5 font-medium hover:bg-amber-100 disabled:opacity-50"
                        >
                          + New session
                        </button>
                      </>
                    ) : (
                      <>
                        <span>Event stream disconnected.</span>
                        <button
                          type="button"
                          onClick={() =>
                            openStream(activeSession.id, activeSession.streamUrl, activeSession.expiresAtMs)
                          }
                          className="rounded border border-amber-400 bg-white px-2 py-0.5 font-medium hover:bg-amber-100"
                        >
                          Reconnect
                        </button>
                      </>
                    )}
                  </div>
                )}

                <div className="flex-1 space-y-4 overflow-y-auto p-4">
                  {activeSession.items.length === 0 && (
                    <p className="text-sm text-slate-500">
                      Session <code>{activeSession.id.slice(0, 8)}</code> is ready. Send a prompt
                      below to start a turn.
                    </p>
                  )}

                  {activeSession.items.map(item => {
                    switch (item.kind) {
                      case 'user':
                        return (
                          <div
                            key={item.id}
                            className="ml-auto max-w-2xl rounded-lg bg-slate-900 px-4 py-2.5 text-sm text-white"
                          >
                            <p className="whitespace-pre-wrap wrap-break-word">{item.content}</p>
                          </div>
                        );

                      case 'assistant':
                        return (
                          <div
                            key={item.id}
                            className="rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-900"
                          >
                            <div className="mb-1 text-[11px] font-mono text-slate-400">
                              assistant · turn {item.turn}
                            </div>
                            <div className="whitespace-pre-wrap wrap-break-word leading-relaxed">
                              {item.text}
                            </div>
                          </div>
                        );

                      case 'tool':
                        return <ToolCard key={item.id} item={item} />;

                      case 'system':
                        return (
                          <div
                            key={item.id}
                            className={`rounded-lg border px-3 py-2 text-xs ${
                              item.level === 'error'
                                ? 'border-rose-300 bg-rose-50 text-rose-900'
                                : 'border-slate-200 bg-slate-50 text-slate-700'
                            }`}
                          >
                            {item.text}
                          </div>
                        );
                    }
                  })}

                  {activeSession.doneInfo && (
                    <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 font-mono text-xs text-emerald-900">
                      Done ({activeSession.doneInfo.stopReason}) · {activeSession.doneInfo.turns} turn
                      {activeSession.doneInfo.turns === 1 ? '' : 's'} · $
                      {activeSession.doneInfo.totalCostUsd.toFixed(4)}
                      {activeSession.doneInfo.resultPath && (
                        <> · result: <code>{activeSession.doneInfo.resultPath}</code></>
                      )}
                      {activeSession.doneInfo.traceId && (
                        <>
                          {' · '}
                          <a
                            href={buildTraceExplorerUrl(activeSession.doneInfo.traceId)}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="font-medium text-blue-800 underline"
                          >
                            View trace
                          </a>
                        </>
                      )}
                    </div>
                  )}

                  <div ref={timelineEndRef} />
                </div>

                <form
                  onSubmit={handleFormSubmit}
                  className="border-t border-slate-200 bg-slate-50 p-3"
                >
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <textarea
                      value={prompt}
                      onChange={event => setPrompt(event.target.value)}
                      onKeyDown={handleKeyDown}
                      rows={2}
                      placeholder="Send a prompt to Boty… (Cmd/Ctrl+Enter to send)"
                      disabled={isBusy}
                      className="flex-1 resize-none rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:outline-none disabled:bg-slate-100"
                    />
                    <div className="flex shrink-0 items-end gap-2">
                      {isBusy && (
                        <button
                          type="button"
                          onClick={() => void handleCancel()}
                          disabled={activeSession.status === 'cancelling'}
                          className="rounded-md border border-rose-300 bg-rose-50 px-3 py-2 text-sm font-medium text-rose-800 hover:bg-rose-100 disabled:opacity-50"
                        >
                          {activeSession.status === 'cancelling' ? 'Cancelling…' : 'Cancel'}
                        </button>
                      )}
                      <button
                        type="submit"
                        disabled={isBusy || prompt.trim().length === 0}
                        className="rounded-md bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800 disabled:opacity-50"
                      >
                        Send
                      </button>
                    </div>
                  </div>
                </form>
              </>
            )}
          </div>

          {activeSession && drawerOpen && (
            <EventDrawer
              transcriptEdits={activeSession.transcriptEdits}
              rawEvents={activeSession.rawEvents}
              onClose={() => setDrawerOpen(false)}
            />
          )}
        </div>
      </div>
    </div>
  );
}
