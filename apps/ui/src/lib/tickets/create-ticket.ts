import { readTicketsConfig, type TicketsEnv } from './config';

export interface CreateTicketInput {
  title: string;
  repo: string;
  description: string;
  type: string;
  priority: string;
}

export type CreateTicketResult =
  | { state: 'not_configured'; missing: string[] }
  | { state: 'ok'; id: string; url: string }
  | { state: 'validation_error'; message: string }
  | { state: 'error'; message: string };

const NOTION_API = 'https://api.notion.com/v1';

const VALID_TYPES = ['feature', 'bug', 'chore', 'check'] as const;
const VALID_PRIORITIES = ['P0', 'P1', 'P2', 'P3'] as const;

function validateInput(input: unknown): CreateTicketInput | string {
  if (typeof input !== 'object' || input === null) {
    return 'Invalid input: expected an object';
  }

  const record = input as Record<string, unknown>;

  const title = record.title;
  if (typeof title !== 'string' || title.trim() === '') {
    return 'Title is required';
  }

  const repo = record.repo;
  if (typeof repo !== 'string' || repo.trim() === '') {
    return 'Repo is required';
  }

  const description = record.description;
  if (typeof description !== 'string') {
    return 'Description must be a string';
  }

  const type = record.type;
  if (typeof type !== 'string' || !VALID_TYPES.includes(type as typeof VALID_TYPES[number])) {
    return `Type must be one of: ${VALID_TYPES.join(', ')}`;
  }

  const priority = record.priority;
  if (typeof priority !== 'string' || !VALID_PRIORITIES.includes(priority as typeof VALID_PRIORITIES[number])) {
    return `Priority must be one of: ${VALID_PRIORITIES.join(', ')}`;
  }

  return {
    title: title.trim(),
    repo: repo.trim(),
    description: description.trim(),
    type,
    priority,
  };
}

function buildNotionProperties(input: CreateTicketInput): Record<string, unknown> {
  return {
    Title: {
      title: [
        {
          text: { content: input.title },
        },
      ],
    },
    Repo: {
      rich_text: [
        {
          text: { content: input.repo },
        },
      ],
    },
    Description: {
      rich_text: input.description ? [
        {
          text: { content: input.description },
        },
      ] : [],
    },
    Type: {
      select: { name: input.type },
    },
    Priority: {
      select: { name: input.priority },
    },
    Status: {
      status: { name: 'New' },
    },
    Source: {
      select: { name: 'iker' },
    },
  };
}

export async function createTicket(
  env: TicketsEnv,
  fetchFn: typeof fetch,
  input: unknown,
): Promise<CreateTicketResult> {
  try {
    const config = readTicketsConfig(env);
    if (!config.configured) {
      return { state: 'not_configured', missing: config.missing };
    }

    const validatedInput = validateInput(input);
    if (typeof validatedInput === 'string') {
      return { state: 'validation_error', message: validatedInput };
    }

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
      
      if (!database.ok) {
        return { state: 'error', message: 'Could not connect to Notion. Please try again later.' };
      }

      const body: unknown = await database.json();
      if (typeof body !== 'object' || body === null || !Array.isArray((body as { data_sources?: unknown }).data_sources)) {
        return { state: 'error', message: 'Could not read Notion database configuration.' };
      }

      const firstSource: unknown = (body as { data_sources: unknown[] }).data_sources[0];
      if (typeof firstSource !== 'object' || firstSource === null || typeof (firstSource as { id?: unknown }).id !== 'string') {
        return { state: 'error', message: 'Could not read Notion database configuration.' };
      }

      dataSourceId = (firstSource as { id: string }).id;
    }

    const properties = buildNotionProperties(validatedInput);

    const response = await fetchFn(`${NOTION_API}/data_sources/${encodeURIComponent(dataSourceId)}/pages`, {
      method: 'POST',
      headers,
      cache: 'no-store',
      body: JSON.stringify({ properties }),
    });

    if (!response.ok) {
      return { state: 'error', message: 'Could not create ticket in Notion. Please try again later.' };
    }

    const result: unknown = await response.json();
    if (typeof result !== 'object' || result === null) {
      return { state: 'error', message: 'Could not create ticket in Notion. Please try again later.' };
    }

    const resultRecord = result as Record<string, unknown>;
    const id = resultRecord.id;
    const url = resultRecord.url;

    if (typeof id !== 'string' || typeof url !== 'string') {
      return { state: 'error', message: 'Could not create ticket in Notion. Please try again later.' };
    }

    return { state: 'ok', id, url };
  } catch {
    return { state: 'error', message: 'Could not create ticket. Please try again later.' };
  }
}
