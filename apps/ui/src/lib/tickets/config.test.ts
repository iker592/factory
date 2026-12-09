import { expect, it } from 'vitest';
import { readTicketsConfig } from './config';

it('reports a missing token when the database ID is set', () => {
  expect(readTicketsConfig({ NOTION_TICKETS_DB_ID: 'database' })).toEqual({
    configured: false,
    missing: ['NOTION_TOKEN'],
  });
});

it('reports both database ID names when neither is set', () => {
  expect(readTicketsConfig({ NOTION_TOKEN: 'test-token', NOTION_TICKETS_DB_ID: ' ' })).toEqual({
    configured: false,
    missing: ['NOTION_TICKETS_DB_ID', 'NOTION_TICKETS_DATABASE_ID'],
  });
});

it('accepts the fallback database ID when the canonical ID is empty', () => {
  expect(readTicketsConfig({
    NOTION_TOKEN: 'test-token',
    NOTION_TICKETS_DB_ID: '',
    NOTION_TICKETS_DATABASE_ID: 'fallback',
  })).toEqual({
    configured: true,
    token: 'test-token',
    databaseId: 'fallback',
    dataSourceId: null,
  });
});
