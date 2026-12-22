import { computeRunMetrics, type BoardEvent, type DagSpec, type RunMetrics } from '@factory/observability';
import type { FactoryDataSource } from './data-source';

export async function getRunMetrics(
  source: FactoryDataSource,
  runId: string,
  run: { events: BoardEvent[]; dag: DagSpec | null },
): Promise<RunMetrics> {
  const streams = await Promise.all(
    (run.dag?.nodes ?? []).map(node => source.getNodeStream(runId, node.id)),
  );
  return computeRunMetrics(run.events, streams.flat());
}
