export const TICKETS_DATABASE_URL = 'https://app.notion.com/p/4316a0247dd281c694a9e9087c3d2592';

export type TicketsEnv = Readonly<Record<string, string | undefined>>;

type TicketsConfig =
  | { configured: false; missing: string[] }
  | { configured: true; token: string; databaseId: string; dataSourceId: string | null };

export function readTicketsConfig(env: TicketsEnv): TicketsConfig {
  const token = env.NOTION_TOKEN?.trim();
  const databaseId = env.NOTION_TICKETS_DB_ID?.trim() || env.NOTION_TICKETS_DATABASE_ID?.trim();

  if (!token || !databaseId) {
    const missing: string[] = [];
    if (!token) missing.push('NOTION_TOKEN');
    if (!databaseId) missing.push('NOTION_TICKETS_DB_ID', 'NOTION_TICKETS_DATABASE_ID');
    return { configured: false, missing };
  }

  return {
    configured: true,
    token,
    databaseId,
    dataSourceId: env.NOTION_TICKETS_DATA_SOURCE_ID?.trim() || null,
  };
}
