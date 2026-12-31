import type { BoardEvent, DagSpec, StreamChunk } from '@factory/observability';
import type { FactoryDataSource, RunSummary } from './data-source';
import { fixtures } from './fixtures';

export function createFixtureDataSource(now: () => number): FactoryDataSource {
  const liveStart = now();
  const runs = fixtures.map((fixture, index) => {
    const start = fixture.live ? liveStart : liveStart - (index + 1) * 86_400_000;
    const timestamp = (offset: number): string => new Date(start + offset).toISOString();
    return {
      ...fixture,
      start,
      events: fixture.events.map(([offset, event], index) => ({
        offset, item: { ...event, runId: fixture.id, seq: index + 1, ts: timestamp(offset) },
      })),
      streams: new Map(Object.entries(fixture.streams).map(([nodeId, chunks]) => [
        nodeId,
        chunks.map(([offset, chunk], index) => ({
          offset, item: { ...chunk, runId: fixture.id, nodeId, seq: index + 1, ts: timestamp(offset) },
        })),
      ])),
    };
  });

  function visible<T extends { seq: number }>(
    run: (typeof runs)[number],
    items: { offset: number; item: T }[],
    afterSeq: number,
  ): T[] {
    const elapsed = run.live ? now() - run.start : Infinity;
    return items.filter(({ offset, item }) => offset <= elapsed && item.seq > afterSeq)
      .map(({ item }) => item);
  }

  return {
    listRuns(): Promise<RunSummary[]> {
      const summaries = runs.flatMap<RunSummary>(run => {
        const events = visible(run, run.events, 0);
        const queued = events.find(event => event.kind === 'run.queued');
        const finished = events.findLast(event => event.kind === 'run.finished');
        return queued ? [{
          id: run.id,
          title: queued.title,
          repo: queued.repo,
          status: finished?.status ?? 'running',
          ...(run.traceId !== undefined ? { traceId: run.traceId } : {}),
        }] : [];
      });
      return Promise.resolve(summaries);
    },
    getRun(runId): Promise<{ events: BoardEvent[]; dag: DagSpec | null; traceId?: string } | null> {
      const run = runs.find(run => run.id === runId);
      if (!run) return Promise.resolve(null);
      const events = visible(run, run.events, 0);
      const dag = events.findLast(event => event.kind === 'dag.submitted')?.dag ?? null;
      return Promise.resolve({
        events,
        dag,
        ...(run.traceId !== undefined ? { traceId: run.traceId } : {}),
      });
    },
    getNodeStream(runId, nodeId, afterSeq = 0): Promise<StreamChunk[]> {
      const run = runs.find(run => run.id === runId);
      return Promise.resolve(run ? visible(run, run.streams.get(nodeId) ?? [], afterSeq) : []);
    },
    getBoardEvents(runId, afterSeq = 0): Promise<BoardEvent[]> {
      const run = runs.find(run => run.id === runId);
      return Promise.resolve(run ? visible(run, run.events, afterSeq) : []);
    },
  };
}
