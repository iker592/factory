import { expect, it } from 'vitest';
import { createFixtureDataSource } from './fixture-source';
import { isNodeDone } from './transcript';

it('reveals live events and chunks by offset, with exclusive sequence cursors', async () => {
  let now = 1000;
  const source = createFixtureDataSource(() => now);
  const events = await source.getBoardEvents('live');
  const stream = await source.getNodeStream('live', 'coordinator');
  expect(events.map(event => event.kind)).toEqual(['run.queued', 'dag.submitted', 'node.started']);
  expect(stream.map(chunk => chunk.type)).toEqual(['text']);
  expect((await source.listRuns()).find(run => run.id === 'live')?.status).toBe('running');

  now += 2999;
  expect(await source.getNodeStream('live', 'coordinator', 1)).toEqual([]);
  expect(await source.getBoardEvents('live', events.at(-1)?.seq)).toMatchObject([{ seq: 4, kind: 'node.message' }]);

  now += 1;
  expect(await source.getBoardEvents('live', 4)).toMatchObject([{ seq: 5, kind: 'node.finished' }]);
  expect(isNodeDone(await source.getNodeStream('live', 'coordinator', 1))).toBe(true);

  now += 57_000;
  const finished = await source.getRun('live');
  expect(finished?.events.at(-1)).toMatchObject({ kind: 'run.finished', status: 'passed' });
  expect(isNodeDone(await source.getNodeStream('live', 'builder'))).toBe(true);
  expect((await source.listRuns()).find(run => run.id === 'live')?.status).toBe('passed');
});

it('returns null for unknown runs', async () => {
  expect(await createFixtureDataSource(() => 0).getRun('missing')).toBeNull();
});
