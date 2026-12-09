/**
 * Notion intake worker - polls tickets and hands them to the coordinator
 */

import type { NotionClient, NotionTicket, NotionUpdateRequest } from './notion-client.js';

export interface IntakeWorkerConfig {
  notionClient: NotionClient;
  pollIntervalMs?: number;
  onTicket: (ticket: NotionTicket) => Promise<IntakeResult>;
}

export interface IntakeResult {
  runId: string;
  prUrl?: string;
  status: 'in_progress' | 'pr_open' | 'merged' | 'rejected';
}

export interface IntakeWorkerState {
  isRunning: boolean;
  processedTickets: Set<string>;
  currentTicket?: NotionTicket | undefined;
}

/**
 * Intake worker that polls Notion for new tickets and processes them
 */
export class IntakeWorker {
  private config: IntakeWorkerConfig;
  private state: IntakeWorkerState;
  private pollInterval: ReturnType<typeof setInterval> | undefined = undefined;

  constructor(config: IntakeWorkerConfig) {
    this.config = config;
    this.state = {
      isRunning: false,
      processedTickets: new Set(),
    };
  }

  /**
   * Start the intake worker (polls in background)
   */
  start(): void {
    if (this.state.isRunning) {
      return;
    }

    this.state.isRunning = true;
    this.pollOnce().catch(() => {
      // Initial poll error is logged but doesn't stop the worker
    });

    const intervalMs = this.config.pollIntervalMs ?? 30000; // Default 30s
    this.pollInterval = setInterval(() => {
      this.pollOnce().catch(() => {
        // Poll errors are logged but don't stop the worker
      });
    }, intervalMs);
  }

  /**
   * Stop the intake worker
   */
  stop(): void {
    if (this.pollInterval !== undefined) {
      clearInterval(this.pollInterval);
    }
    this.pollInterval = undefined;
    this.state.isRunning = false;
  }

  /**
   * Poll once for new tickets (exposed for testing)
   */
  async pollOnce(): Promise<void> {
    const tickets = await this.config.notionClient.queryNewTickets();
    
    for (const ticket of tickets) {
      // Skip if already processed (idempotent)
      if (this.state.processedTickets.has(ticket.id)) {
        continue;
      }

      this.state.currentTicket = ticket;
      
      try {
        // Mark as triaged immediately to prevent double-processing
        await this.config.notionClient.updateTicket(ticket.id, {
          status: 'Triaged',
        });
        
        // Track as processed
        this.state.processedTickets.add(ticket.id);
        
        // Generate run ID
        const runId = `run-${Date.now()}-${ticket.id.slice(0, 8)}`;
        
        // Update with run ID
        await this.config.notionClient.updateTicket(ticket.id, {
          runId,
        });
        
        // Hand to coordinator
        const result = await this.config.onTicket(ticket);
        
        // Update status based on result
        const statusMap: Record<string, NotionTicket['status']> = {
          'in_progress': 'In progress',
          'pr_open': 'PR open',
          'merged': 'Merged',
          'rejected': 'Rejected',
        };
        
        const updateRequest: NotionUpdateRequest = {};
        const mappedStatus = statusMap[result.status];
        if (mappedStatus !== undefined) {
          updateRequest.status = mappedStatus;
        }
        if (result.prUrl !== undefined) {
          updateRequest.pr = result.prUrl;
        }
        await this.config.notionClient.updateTicket(ticket.id, updateRequest);
      } catch (error) {
        console.error(`Failed to process ticket ${ticket.id}:`, error);
        
        // Mark as rejected on error
        await this.config.notionClient.updateTicket(ticket.id, {
          status: 'Rejected',
        }).catch(() => {
          // Ignore update errors
        });
      } finally {
        delete this.state.currentTicket;
      }
    }
  }

  /**
   * Get current worker state
   */
  getState(): IntakeWorkerState {
    return {
      ...this.state,
      processedTickets: new Set(this.state.processedTickets),
    };
  }
}
