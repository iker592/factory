import { readTicketsConfig, type TicketsEnv } from './config';
import { isRecord, mapNotionRows } from './map-notion-rows';
import type { Ticket } from './types';

type TicketsResult =
  | { state: 'not_configured'; missing: string[] }
  | { state: 'ok'; tickets: Ticket[] }
  | { state: 'error'; message: string };

const NOTION_API = 'https://api.notion.com/v1';

export async function loadTickets(env: TicketsEnv, fetchFn: typeof fetch): Promise<TicketsResult> {
  const error = { state: 'error', message: 'Could not load tickets from Notion.' } satisfies TicketsResult;

  try {
    const config = readTicketsConfig(env);
    if (!config.configured) return { state: 'not_configured', missing: config.missing };

    const headers = {
      Authorization: `Bearer ${config.token}`,
      'Notion-Version': '2025-09-03',
      'Content-Type': 'application/json',
    };
    let dataSourceId = config.dataSourceId;

    if (!dataSourceId) {
      const database = await fetchFn(`${NOTION_API}/databases/${encodeURIComponent(config.databaseId)}`, {
        method: 'GET',
        headers,
        cache: 'no-store',
      });
      if (!database.ok) return error;
      const body: unknown = await database.json();
      if (!isRecord(body) || !Array.isArray(body.data_sources)) return error;

      const firstSource: unknown = body.data_sources[0];
      if (!isRecord(firstSource) || typeof firstSource.id !== 'string' || !firstSource.id) return error;
      dataSourceId = firstSource.id;
    }

    const response = await fetchFn(`${NOTION_API}/data_sources/${encodeURIComponent(dataSourceId)}/query`, {
      method: 'POST',
      headers,
      cache: 'no-store',
      body: JSON.stringify({
        sorts: [{ property: 'Created', direction: 'descending' }],
        page_size: 100,
      }),
    });
    if (!response.ok) return error;

    const body: unknown = await response.json();
    if (!isRecord(body) || !Array.isArray(body.results)) return error;
    return { state: 'ok', tickets: mapNotionRows(body) };
  } catch {
    return error;
  }
}
