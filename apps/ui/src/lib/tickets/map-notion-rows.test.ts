import { expect, it } from 'vitest';
import fixture from './fixtures/query-response.json';
import { mapNotionRows } from './map-notion-rows';

it('maps Notion properties and filters the example row', () => {
  expect(mapNotionRows(fixture)).toEqual([
    {
      id: '11111111-1111-4111-8111-000000000002',
      title: 'Fix run summary',
      repo: 'iker592/factory',
      description: 'Show the latest status.',
      type: 'bug',
      priority: 'P1',
      status: 'PR open',
      source: 'monitoring',
      prUrl: 'https://github.com/iker592/factory/pull/42',
      runId: 'run-42',
      created: '2026-12-09T15:00:00.000Z',
      url: 'https://www.notion.so/11111111111141118111000000000002',
    },
    {
      id: '11111111-1111-4111-8111-000000000003',
      title: 'Add a filter',
      repo: 'iker592/factory',
      description: '',
      type: 'feature',
      priority: '',
      status: 'New',
      source: 'iker',
      prUrl: null,
      runId: '',
      created: '2026-12-09T14:00:00.000Z',
      url: 'https://www.notion.so/11111111111141118111000000000003',
    },
  ]);
});

it('skips malformed rows and handles an invalid response shape', () => {
  expect(mapNotionRows({ results: [null, { id: 1 }, { id: 'row', url: 'url', properties: [] }] })).toEqual([]);
  expect(mapNotionRows({ results: {} })).toEqual([]);
});
