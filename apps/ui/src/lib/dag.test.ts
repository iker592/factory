import type { BoardEvent } from '@factory/observability';
import { describe, expect, it } from 'vitest';
import { layoutDag, nodeStatuses } from './dag';
import { createFixtureDataSource } from './fixture-source';

describe('layoutDag', () => {
  it('places parallel builders in the same layer and points edges downward', async () => {
    const run = await createFixtureDataSource(() => 0).getRun('passing');
    if (!run?.dag) throw new Error('Expected the passing fixture DAG');
    const layout = layoutDag(run.dag);
    const depths = Object.fromEntries(layout.nodes.map(node => [node.id, node.depth]));
    expect(depths).toEqual({
      coordinator: 0, 'builder-api': 1, 'builder-ui': 1, 'verify-api': 2, 'verify-ui': 2, reviewer: 3,
    });
    expect(layout.edges).toHaveLength(6);
    for (const edge of layout.edges) expect(edge.y1).toBeLessThan(edge.y2);
  });
});

describe('nodeStatuses', () => {
  it('tracks the failed attempt, retry and final pass in sequence order', async () => {
    const source = createFixtureDataSource(() => 0);
    const events = await source.getBoardEvents('passing');
    const through = (seq: number): ReturnType<typeof nodeStatuses> => nodeStatuses(events.filter(event => event.seq <= seq).reverse());
    expect(through(2)['builder-api']).toEqual({ status: 'pending', attempts: 0 });
    expect(through(9)['builder-api']).toEqual({ status: 'failed', attempts: 1 });
    expect(through(10)['builder-api']).toEqual({ status: 'running', attempts: 2 });
    expect(nodeStatuses(events)['builder-api']).toEqual({ status: 'passed', attempts: 2 });
  });

  it('records a skipped node', () => {
    const events: BoardEvent[] = [{
      kind: 'node.finished', nodeId: 'skipped', status: 'skipped', attempt: 1,
      runId: 'run', seq: 1, ts: '2026-01-01T00:00:00Z',
    }];
    expect(nodeStatuses(events).skipped).toEqual({ status: 'skipped', attempts: 1 });
  });
});
