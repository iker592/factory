'use client';

import { useEffect, useState } from 'react';

export function usePoll<T extends { seq: number }>(
  initial: T[],
  endpoint: string,
  isFinished: (items: T[]) => boolean,
  onUpdate?: () => void,
): { items: T[]; finished: boolean } {
  const [items, setItems] = useState(initial);
  const [runFinished, setRunFinished] = useState(false);
  const cursor = items.reduce((last, item) => Math.max(last, item.seq), 0);
  const finished = runFinished || isFinished(items);

  useEffect(() => {
    if (finished) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;

    function schedulePoll(): void {
      timer = setTimeout(() => {
        void poll();
      }, 1500);
    }

    async function poll(): Promise<void> {
      try {
        const response = await fetch(`${endpoint}?after=${cursor}`, {
          signal: controller.signal,
          cache: 'no-store',
        });
        if (response.ok) {
          // The endpoint returns the same adapter type as the initial server snapshot.
          const next = await response.json() as T[];
          if (controller.signal.aborted) return;
          const terminal = response.headers.get('X-Run-Finished') === 'true';
          if (terminal) setRunFinished(true);
          if (next.length > 0) {
            setItems(previous => [...previous, ...next]);
            onUpdate?.();
          }
          if (terminal || next.length > 0) return;
        }
      } catch {
        // Retry transient failures on the next poll.
      }
      if (!controller.signal.aborted) schedulePoll();
    }

    schedulePoll();
    return (): void => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [cursor, endpoint, finished, onUpdate]);

  return { items, finished };
}
