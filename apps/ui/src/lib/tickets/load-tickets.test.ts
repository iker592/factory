import { expect, it, vi } from 'vitest';
import fixture from './fixtures/query-response.json';
import { loadTickets } from './load-tickets';
import { mapNotionRows } from './map-notion-rows';

const env = { NOTION_TOKEN: 'test-token', NOTION_TICKETS_DB_ID: 'database' };
const directEnv = { ...env, NOTION_TICKETS_DATA_SOURCE_ID: 'source' };
const queryUrl = 'https://api.notion.com/v1/data_sources/source/query';
const headers = {
  Authorization: 'Bearer test-token',
  'Notion-Version': '2025-09-03',
  'Content-Type': 'application/json',
};
const queryOptions = {
  method: 'POST',
  headers,
  cache: 'no-store',
  body: JSON.stringify({ sorts: [{ property: 'Created', direction: 'descending' }], page_size: 100 }),
};

it('reports missing configuration without calling fetch', async () => {
  const fetchFn = vi.fn<typeof fetch>();
  expect(await loadTickets({}, fetchFn)).toEqual({
    state: 'not_configured',
    missing: ['NOTION_TOKEN', 'NOTION_TICKETS_DB_ID', 'NOTION_TICKETS_DATABASE_ID'],
  });
  expect(fetchFn).not.toHaveBeenCalled();
});

it('looks up the first data source and queries its tickets', async () => {
  const fetchFn = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data_sources: [{ id: 'source' }, { id: 'other' }] }))
    .mockResolvedValueOnce(Response.json(fixture));

  expect(await loadTickets(env, fetchFn)).toEqual({ state: 'ok', tickets: mapNotionRows(fixture) });
  expect(fetchFn.mock.calls).toEqual([
    ['https://api.notion.com/v1/databases/database', { method: 'GET', headers, cache: 'no-store' }],
    [queryUrl, queryOptions],
  ]);
});

it('queries the configured data source directly', async () => {
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ results: [] }));
  expect(await loadTickets(directEnv, fetchFn)).toEqual({ state: 'ok', tickets: [] });
  expect(fetchFn.mock.calls).toEqual([[queryUrl, queryOptions]]);
});

it('follows the cursor when the first page contains only examples', async () => {
  const fetchFn = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({
      results: fixture.results.slice(0, 1),
      has_more: true,
      next_cursor: 'page-two',
    }))
    .mockResolvedValueOnce(Response.json({
      results: fixture.results.slice(1),
      has_more: false,
      next_cursor: null,
    }));

  expect(await loadTickets(directEnv, fetchFn)).toEqual({
    state: 'ok',
    tickets: mapNotionRows(fixture),
  });
  expect(fetchFn.mock.calls).toEqual([
    [queryUrl, queryOptions],
    [queryUrl, {
      ...queryOptions,
      body: JSON.stringify({
        sorts: [{ property: 'Created', direction: 'descending' }],
        page_size: 100,
        start_cursor: 'page-two',
      }),
    }],
  ]);
});

it('stops querying after ten pages', async () => {
  const fetchFn = vi.fn<typeof fetch>().mockImplementation((): Promise<Response> => Promise.resolve(Response.json({
    results: [],
    has_more: true,
    next_cursor: 'another-page',
  })));

  expect(await loadTickets(directEnv, fetchFn)).toEqual({ state: 'ok', tickets: [] });
  expect(fetchFn).toHaveBeenCalledTimes(10);
});

it('returns a sanitized error for a non-2xx response', async () => {
  const fetchFn = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ message: env.NOTION_TOKEN }, { status: 401 }));
  const result = await loadTickets(directEnv, fetchFn);
  expect(result.state).toBe('error');
  if (result.state === 'error') expect(result.message).not.toContain(env.NOTION_TOKEN);
});

it('returns a sanitized error if fetch throws', async () => {
  const fetchFn = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error(env.NOTION_TOKEN));
  expect(await loadTickets(directEnv, fetchFn)).toEqual({
    state: 'error',
    message: 'Could not load tickets from Notion.',
  });
});
