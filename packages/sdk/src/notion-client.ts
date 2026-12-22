/**
 * Notion client interface for ticket intake
 */

export interface NotionTicket {
  id: string;
  title: string;
  repo: string;
  description: string;
  type: 'feature' | 'bug' | 'chore' | 'check';
  priority: 'P0' | 'P1' | 'P2' | 'P3';
  status: 'New' | 'Triaged' | 'In progress' | 'PR open' | 'Merged' | 'Rejected';
  source: 'iker' | 'monitoring' | 'agent';
  pr?: string;
  runId?: string;
  created: string;
}

export interface NotionUpdateRequest {
  status?: NotionTicket['status'];
  runId?: string;
  pr?: string;
}

/**
 * Notion client for reading and updating tickets
 */
export interface NotionClient {
  /**
   * Query tickets with Status=New (excluding Examples)
   */
  queryNewTickets(): Promise<NotionTicket[]>;

  /**
   * Update a ticket (status, run ID, PR URL)
   */
  updateTicket(ticketId: string, update: NotionUpdateRequest): Promise<void>;

  /**
   * Get a specific ticket by ID
   */
  getTicket(ticketId: string): Promise<NotionTicket | null>;
}

/**
 * Real Notion client implementation using Notion API
 */
export class RealNotionClient implements NotionClient {
  private token: string;
  private databaseId: string;

  constructor(token?: string, databaseId?: string) {
    this.token = token ?? process.env['NOTION_TOKEN'] ?? '';
    this.databaseId =
      databaseId ??
      process.env['NOTION_TICKETS_DATABASE_ID'] ??
      process.env['NOTION_TICKETS_DB_ID'] ??
      '';

    if (!this.token) {
      throw new Error('NOTION_TOKEN environment variable is required');
    }
  }

  async queryNewTickets(): Promise<NotionTicket[]> {
    if (!this.databaseId) {
      throw new Error('NOTION_TICKETS_DATABASE_ID environment variable is required');
    }
    const url = `https://api.notion.com/v1/databases/${this.databaseId}/query`;
    
    const response: Response = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${this.token}`,
        'Notion-Version': '2022-06-28',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        filter: {
          property: 'Status',
          status: {
            equals: 'New',
          },
        },
      }),
    });

    if (!response.ok) {
      throw new Error(`Notion API error: ${response.status} ${response.statusText}`);
    }

    const data = await response.json() as { results: Array<{ id: string; properties: Record<string, { title?: Array<{ plain_text: string }>; rich_text?: Array<{ plain_text: string }>; select?: { name: string }; status?: { name: string }; url?: string; created_time?: string }> }> };
    
    return data.results
      .map(page => this.parseTicket(page))
      .filter(ticket => !ticket.title.startsWith('Example:'));
  }

  async updateTicket(ticketId: string, update: NotionUpdateRequest): Promise<void> {
    const url = `https://api.notion.com/v1/pages/${ticketId}`;
    
    const properties: Record<string, { status?: { name: string }; rich_text?: Array<{ text: { content: string } }>; url?: string }> = {};
    
    if (update.status) {
      properties['Status'] = {
        status: { name: update.status },
      };
    }
    
    if (update.runId) {
      properties['Run ID'] = {
        rich_text: [{ text: { content: update.runId } }],
      };
    }
    
    if (update.pr) {
      properties['PR'] = {
        url: update.pr,
      };
    }

    const response: Response = await fetch(url, {
      method: 'PATCH',
      headers: {
        'Authorization': `Bearer ${this.token}`,
        'Notion-Version': '2022-06-28',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ properties }),
    });

    if (!response.ok) {
      throw new Error(`Notion API error: ${response.status} ${response.statusText}`);
    }
  }

  async getTicket(ticketId: string): Promise<NotionTicket | null> {
    const url = `https://api.notion.com/v1/pages/${ticketId}`;
    
    const response: Response = await fetch(url, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${this.token}`,
        'Notion-Version': '2022-06-28',
      },
    });

    if (!response.ok) {
      if (response.status === 404) {
        return null;
      }
      throw new Error(`Notion API error: ${response.status} ${response.statusText}`);
    }

    const page = await response.json() as { id: string; properties: Record<string, { title?: Array<{ plain_text: string }>; rich_text?: Array<{ plain_text: string }>; select?: { name: string }; status?: { name: string }; url?: string; created_time?: string }> };
    return this.parseTicket(page);
  }

  private parseTicket(page: { id: string; properties: Record<string, { title?: Array<{ plain_text: string }>; rich_text?: Array<{ plain_text: string }>; select?: { name: string }; status?: { name: string }; url?: string; created_time?: string }> }): NotionTicket {
    const props = page.properties;
    const joinText = (items?: Array<{ plain_text: string }>): string =>
      items?.map(item => item.plain_text).join('') ?? '';

    const ticket: NotionTicket = {
      id: page.id,
      title: joinText(props['Title']?.title),
      repo: joinText(props['Repo']?.rich_text),
      description: joinText(props['Description']?.rich_text),
      type: (props['Type']?.select?.name as NotionTicket['type']) ?? 'feature',
      priority: (props['Priority']?.select?.name as NotionTicket['priority']) ?? 'P2',
      status: (props['Status']?.status?.name as NotionTicket['status']) ?? 'New',
      source: (props['Source']?.select?.name as NotionTicket['source']) ?? 'iker',
      created: props['Created']?.created_time ?? new Date().toISOString(),
    };

    const prUrl = props['PR']?.url;
    if (prUrl !== undefined) {
      ticket.pr = prUrl;
    }

    const runIdText = joinText(props['Run ID']?.rich_text);
    if (runIdText.length > 0) {
      ticket.runId = runIdText;
    }

    return ticket;
  }
}
