import { describe, it, expect, vi } from 'vitest';
import { createTicket, type CreateTicketInput } from './create-ticket';

describe('createTicket', () => {
  const validInput: CreateTicketInput = {
    title: 'Test ticket',
    repo: 'iker592/factory',
    description: 'Test description',
    type: 'bug',
    priority: 'P2',
  };

  const validEnv = {
    NOTION_TOKEN: 'secret_test_token',
    NOTION_TICKETS_DB_ID: 'db_test_id',
    NOTION_TICKETS_DATA_SOURCE_ID: 'ds_test_id',
  };

  it('returns not_configured when NOTION_TOKEN is missing', async () => {
    const env = { NOTION_TICKETS_DB_ID: 'db_id' };
    const fetchFn = vi.fn();

    const result = await createTicket(env, fetchFn, validInput);

    expect(result).toEqual({
      state: 'not_configured',
      missing: ['NOTION_TOKEN'],
    });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('returns not_configured when database ID is missing', async () => {
    const env = { NOTION_TOKEN: 'token' };
    const fetchFn = vi.fn();

    const result = await createTicket(env, fetchFn, validInput);

    expect(result).toEqual({
      state: 'not_configured',
      missing: ['NOTION_TICKETS_DB_ID', 'NOTION_TICKETS_DATABASE_ID'],
    });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('returns validation_error when title is missing', async () => {
    const fetchFn = vi.fn();
    const input = { ...validInput, title: '' };

    const result = await createTicket(validEnv, fetchFn, input);

    expect(result).toEqual({
      state: 'validation_error',
      message: 'Title is required',
    });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('returns validation_error when repo is missing', async () => {
    const fetchFn = vi.fn();
    const input = { ...validInput, repo: '' };

    const result = await createTicket(validEnv, fetchFn, input);

    expect(result).toEqual({
      state: 'validation_error',
      message: 'Repo is required',
    });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('returns validation_error when type is invalid', async () => {
    const fetchFn = vi.fn();
    const input = { ...validInput, type: 'invalid' };

    const result = await createTicket(validEnv, fetchFn, input);

    expect(result).toEqual({
      state: 'validation_error',
      message: 'Type must be one of: feature, bug, chore, check',
    });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('returns validation_error when priority is invalid', async () => {
    const fetchFn = vi.fn();
    const input = { ...validInput, priority: 'P5' };

    const result = await createTicket(validEnv, fetchFn, input);

    expect(result).toEqual({
      state: 'validation_error',
      message: 'Priority must be one of: P0, P1, P2, P3',
    });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('creates a ticket with data source ID provided', async () => {
    const fetchFn = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({
        id: 'page_123',
        url: 'https://www.notion.so/page_123',
      }),
    });

    const result = await createTicket(validEnv, fetchFn, validInput);

    expect(result).toEqual({
      state: 'ok',
      id: 'page_123',
      url: 'https://www.notion.so/page_123',
    });

    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledWith(
      'https://api.notion.com/v1/data_sources/ds_test_id/pages',
      expect.objectContaining({
        method: 'POST',
        headers: {
          Authorization: 'Bearer secret_test_token',
          'Notion-Version': '2025-09-03',
          'Content-Type': 'application/json',
        },
        cache: 'no-store',
      }),
    );

    const mockCalls = fetchFn.mock.calls as unknown as Array<[string, { body: string }]>;
    const callBody = JSON.parse(mockCalls[0]![1].body) as Record<string, unknown>;
    expect(callBody).toEqual({
      properties: {
        Title: {
          title: [{ text: { content: 'Test ticket' } }],
        },
        Repo: {
          rich_text: [{ text: { content: 'iker592/factory' } }],
        },
        Description: {
          rich_text: [{ text: { content: 'Test description' } }],
        },
        Type: {
          select: { name: 'bug' },
        },
        Priority: {
          select: { name: 'P2' },
        },
        Status: {
          status: { name: 'New' },
        },
        Source: {
          select: { name: 'iker' },
        },
      },
    });
  });

  it('creates a ticket without data source ID by fetching it first', async () => {
    const envWithoutDataSource = {
      NOTION_TOKEN: 'secret_test_token',
      NOTION_TICKETS_DB_ID: 'db_test_id',
    };

    const fetchFn = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({
          data_sources: [{ id: 'fetched_ds_id' }],
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({
          id: 'page_456',
          url: 'https://www.notion.so/page_456',
        }),
      });

    const result = await createTicket(envWithoutDataSource, fetchFn, validInput);

    expect(result).toEqual({
      state: 'ok',
      id: 'page_456',
      url: 'https://www.notion.so/page_456',
    });

    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(fetchFn).toHaveBeenNthCalledWith(
      1,
      'https://api.notion.com/v1/databases/db_test_id',
      expect.objectContaining({
        method: 'GET',
      }),
    );
    expect(fetchFn).toHaveBeenNthCalledWith(
      2,
      'https://api.notion.com/v1/data_sources/fetched_ds_id/pages',
      expect.objectContaining({
        method: 'POST',
      }),
    );
  });

  it('handles empty description', async () => {
    const fetchFn = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({
        id: 'page_789',
        url: 'https://www.notion.so/page_789',
      }),
    });

    const inputWithEmptyDescription = { ...validInput, description: '' };
    const result = await createTicket(validEnv, fetchFn, inputWithEmptyDescription);

    expect(result).toEqual({
      state: 'ok',
      id: 'page_789',
      url: 'https://www.notion.so/page_789',
    });

    const mockCalls = fetchFn.mock.calls as unknown as Array<[string, { body: string }]>;
    const callBody = JSON.parse(mockCalls[0]![1].body) as { properties: { Description: unknown } };
    expect(callBody.properties.Description).toEqual({
      rich_text: [],
    });
  });

  it('returns error when database fetch fails', async () => {
    const envWithoutDataSource = {
      NOTION_TOKEN: 'secret_test_token',
      NOTION_TICKETS_DB_ID: 'db_test_id',
    };

    const fetchFn = vi.fn().mockResolvedValueOnce({
      ok: false,
      status: 404,
    });

    const result = await createTicket(envWithoutDataSource, fetchFn, validInput);

    expect(result).toEqual({
      state: 'error',
      message: 'Could not connect to Notion. Please try again later.',
    });
  });

  it('returns error when page creation fails', async () => {
    const fetchFn = vi.fn().mockResolvedValueOnce({
      ok: false,
      status: 400,
    });

    const result = await createTicket(validEnv, fetchFn, validInput);

    expect(result).toEqual({
      state: 'error',
      message: 'Could not create ticket in Notion. Please try again later.',
    });
  });

  it('returns error when fetch throws', async () => {
    const fetchFn = vi.fn().mockRejectedValueOnce(new Error('Network error'));

    const result = await createTicket(validEnv, fetchFn, validInput);

    expect(result).toEqual({
      state: 'error',
      message: 'Could not create ticket. Please try again later.',
    });
  });

  it('returns error when response has invalid structure', async () => {
    const fetchFn = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({
        id: 'page_123',
        // missing url
      }),
    });

    const result = await createTicket(validEnv, fetchFn, validInput);

    expect(result).toEqual({
      state: 'error',
      message: 'Could not create ticket in Notion. Please try again later.',
    });
  });

  it('trims whitespace from input fields', async () => {
    const fetchFn = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({
        id: 'page_trim',
        url: 'https://www.notion.so/page_trim',
      }),
    });

    const inputWithWhitespace = {
      title: '  Test ticket  ',
      repo: '  iker592/factory  ',
      description: '  Test description  ',
      type: 'bug',
      priority: 'P2',
    };

    await createTicket(validEnv, fetchFn, inputWithWhitespace);

    const mockCalls = fetchFn.mock.calls as unknown as Array<[string, { body: string }]>;
    const callBody = JSON.parse(mockCalls[0]![1].body) as {
      properties: {
        Title: { title: Array<{ text: { content: string } }> };
        Repo: { rich_text: Array<{ text: { content: string } }> };
        Description: { rich_text: Array<{ text: { content: string } }> };
      };
    };
    expect(callBody.properties.Title.title[0]!.text.content).toBe('Test ticket');
    expect(callBody.properties.Repo.rich_text[0]!.text.content).toBe('iker592/factory');
    expect(callBody.properties.Description.rich_text[0]!.text.content).toBe('Test description');
  });
});
