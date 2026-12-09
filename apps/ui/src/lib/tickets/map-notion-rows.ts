import type { Ticket } from './types';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readText(property: unknown, field: 'title' | 'rich_text'): string {
  if (!isRecord(property)) return '';
  const fragments: unknown = property[field];
  if (!Array.isArray(fragments)) return '';
  return fragments.map((fragment: unknown) =>
    isRecord(fragment) && typeof fragment.plain_text === 'string' ? fragment.plain_text : '',
  ).join('');
}

function readName(property: unknown, field: 'select' | 'status'): string {
  if (!isRecord(property)) return '';
  const option = property[field];
  return isRecord(option) && typeof option.name === 'string' ? option.name : '';
}

function readString(property: unknown, field: 'url' | 'created_time'): string {
  if (!isRecord(property)) return '';
  const value = property[field];
  return typeof value === 'string' ? value : '';
}

export function mapNotionRows(apiResponseJson: unknown): Ticket[] {
  if (!isRecord(apiResponseJson) || !Array.isArray(apiResponseJson.results)) return [];

  const tickets: Ticket[] = [];
  const rows: readonly unknown[] = apiResponseJson.results;
  for (const row of rows) {
    if (!isRecord(row) || typeof row.id !== 'string' || typeof row.url !== 'string' ||
        !isRecord(row.properties)) continue;

    const properties = row.properties;
    const title = readText(properties.Title, 'title');
    if (title.startsWith('Example:')) continue;

    tickets.push({
      id: row.id,
      title,
      repo: readText(properties.Repo, 'rich_text'),
      description: readText(properties.Description, 'rich_text'),
      type: readName(properties.Type, 'select'),
      priority: readName(properties.Priority, 'select'),
      status: readName(properties.Status, 'status'),
      source: readName(properties.Source, 'select'),
      prUrl: readString(properties.PR, 'url') || null,
      runId: readText(properties['Run ID'], 'rich_text'),
      created: readString(properties.Created, 'created_time'),
      url: row.url,
    });
  }
  return tickets;
}
