import { describe, it, expect, beforeEach } from 'vitest';
import { IntakeWorker } from '../packages/sdk/src/intake-worker.js';
import type { NotionClient, NotionTicket, NotionUpdateRequest } from '../packages/sdk/src/notion-client.js';

class FakeNotionClient implements NotionClient {
  private tickets: Map<string, NotionTicket> = new Map();
  private updates: Map<string, NotionUpdateRequest[]> = new Map();

  addTicket(ticket: NotionTicket): void {
    this.tickets.set(ticket.id, ticket);
  }

  async queryNewTickets(): Promise<NotionTicket[]> {
    return Array.from(this.tickets.values())
      .filter(t => t.status === 'New')
      .filter(t => !t.title.startsWith('Example:'));
  }

  async updateTicket(ticketId: string, update: NotionUpdateRequest): Promise<void> {
    const ticket = this.tickets.get(ticketId);
    if (!ticket) {
      throw new Error(`Ticket ${ticketId} not found`);
    }

    // Apply update
    if (update.status) {
      ticket.status = update.status;
    }
    if (update.runId) {
      ticket.runId = update.runId;
    }
    if (update.pr) {
      ticket.pr = update.pr;
    }

    // Track update
    if (!this.updates.has(ticketId)) {
      this.updates.set(ticketId, []);
    }
    this.updates.get(ticketId)?.push(update);
  }

  async getTicket(ticketId: string): Promise<NotionTicket | null> {
    return this.tickets.get(ticketId) ?? null;
  }

  getUpdates(ticketId: string): NotionUpdateRequest[] {
    const updates = this.updates.get(ticketId);
    return updates ?? [];
  }
}

describe('IntakeWorker', () => {
  let fakeClient: FakeNotionClient;

  beforeEach(() => {
    fakeClient = new FakeNotionClient();
  });

  it('should process a new ticket', async () => {
    const ticket: NotionTicket = {
      id: 'ticket-1',
      title: 'Implement feature X',
      repo: 'owner/repo',
      description: 'Add feature X',
      type: 'feature',
      priority: 'P1',
      status: 'New',
      source: 'iker',
      created: new Date().toISOString(),
    };

    fakeClient.addTicket(ticket);

    let handledTicket: NotionTicket | null = null;

    const worker = new IntakeWorker({
      notionClient: fakeClient,
      onTicket: async (t) => {
        handledTicket = t;
        return {
          runId: 'run-123',
          prUrl: 'https://github.com/owner/repo/pull/1',
          status: 'pr_open',
        };
      },
    });

    await worker.pollOnce();

    expect(handledTicket).not.toBeNull();
    expect(handledTicket?.id).toBe('ticket-1');

    const updates = fakeClient.getUpdates('ticket-1');
    expect(updates.length).toBeGreaterThan(0);
    
    // Should have been marked as triaged
    expect(updates.some(u => u.status === 'Triaged')).toBe(true);
    
    // Should have been updated with PR
    expect(updates.some(u => u.status === 'PR open')).toBe(true);
    expect(updates.some(u => u.pr === 'https://github.com/owner/repo/pull/1')).toBe(true);
  });

  it('should skip tickets starting with Example:', async () => {
    const exampleTicket: NotionTicket = {
      id: 'ticket-example',
      title: 'Example: Sample ticket',
      repo: 'owner/repo',
      description: 'Example',
      type: 'feature',
      priority: 'P1',
      status: 'New',
      source: 'iker',
      created: new Date().toISOString(),
    };

    fakeClient.addTicket(exampleTicket);

    let callCount = 0;

    const worker = new IntakeWorker({
      notionClient: fakeClient,
      onTicket: async () => {
        callCount++;
        return {
          runId: 'run-123',
          status: 'in_progress',
        };
      },
    });

    await worker.pollOnce();

    expect(callCount).toBe(0);
  });

  it('should be idempotent - not process same ticket twice', async () => {
    const ticket: NotionTicket = {
      id: 'ticket-2',
      title: 'Fix bug Y',
      repo: 'owner/repo',
      description: 'Fix bug',
      type: 'bug',
      priority: 'P0',
      status: 'New',
      source: 'monitoring',
      created: new Date().toISOString(),
    };

    fakeClient.addTicket(ticket);

    let callCount = 0;

    const worker = new IntakeWorker({
      notionClient: fakeClient,
      onTicket: async () => {
        callCount++;
        // Reset to New to simulate a re-query
        ticket.status = 'New';
        return {
          runId: 'run-456',
          status: 'in_progress',
        };
      },
    });

    await worker.pollOnce();
    expect(callCount).toBe(1);

    // Poll again - should not process the same ticket
    await worker.pollOnce();
    expect(callCount).toBe(1);
  });

  it('should mark ticket as rejected on error', async () => {
    const ticket: NotionTicket = {
      id: 'ticket-3',
      title: 'Failing ticket',
      repo: 'owner/repo',
      description: 'This will fail',
      type: 'feature',
      priority: 'P2',
      status: 'New',
      source: 'agent',
      created: new Date().toISOString(),
    };

    fakeClient.addTicket(ticket);

    const worker = new IntakeWorker({
      notionClient: fakeClient,
      onTicket: async () => {
        throw new Error('Processing failed');
      },
    });

    await worker.pollOnce();

    const updates = fakeClient.getUpdates('ticket-3');
    expect(updates.some(u => u.status === 'Rejected')).toBe(true);
  });

  it('should track processed tickets in state', async () => {
    const ticket: NotionTicket = {
      id: 'ticket-4',
      title: 'State test',
      repo: 'owner/repo',
      description: 'Test state tracking',
      type: 'chore',
      priority: 'P3',
      status: 'New',
      source: 'iker',
      created: new Date().toISOString(),
    };

    fakeClient.addTicket(ticket);

    const worker = new IntakeWorker({
      notionClient: fakeClient,
      onTicket: async () => ({
        runId: 'run-789',
        status: 'merged',
      }),
    });

    const stateBefore = worker.getState();
    expect(stateBefore.processedTickets.size).toBe(0);

    await worker.pollOnce();

    const stateAfter = worker.getState();
    expect(stateAfter.processedTickets.size).toBe(1);
    expect(stateAfter.processedTickets.has('ticket-4')).toBe(true);
  });

  it('should process multiple new tickets in one poll', async () => {
    const ticket1: NotionTicket = {
      id: 'ticket-5',
      title: 'First ticket',
      repo: 'owner/repo',
      description: 'First',
      type: 'feature',
      priority: 'P1',
      status: 'New',
      source: 'iker',
      created: new Date().toISOString(),
    };

    const ticket2: NotionTicket = {
      id: 'ticket-6',
      title: 'Second ticket',
      repo: 'owner/repo',
      description: 'Second',
      type: 'bug',
      priority: 'P0',
      status: 'New',
      source: 'monitoring',
      created: new Date().toISOString(),
    };

    fakeClient.addTicket(ticket1);
    fakeClient.addTicket(ticket2);

    const processed: string[] = [];

    const worker = new IntakeWorker({
      notionClient: fakeClient,
      onTicket: async (t) => {
        processed.push(t.id);
        return {
          runId: `run-${t.id}`,
          status: 'in_progress',
        };
      },
    });

    await worker.pollOnce();

    expect(processed).toHaveLength(2);
    expect(processed).toContain('ticket-5');
    expect(processed).toContain('ticket-6');
  });
});
