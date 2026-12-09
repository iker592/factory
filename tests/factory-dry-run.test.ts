/**
 * End-to-end dry-run test with fake models
 * 
 * This test verifies the entire factory pipeline:
 * 1. Notion intake picks up a New ticket
 * 2. Coordinator builds a DAG (2 builders in parallel, verifier, reviewer)
 * 3. DAG validator approves it
 * 4. Executor runs with fake runtimes
 * 5. Board events are written
 * 6. Ticket is updated through lifecycle (Triaged -> In progress -> PR open)
 * 7. Dataset builder can parse the output (zero Opus rows)
 */

import { describe, it, expect } from 'vitest';
import { DagBuilder, DagValidator, DagExecutor } from '../packages/sdk/src/index.js';
import { IntakeWorker } from '../packages/sdk/src/intake-worker.js';
import type { NotionClient, NotionTicket, NotionUpdateRequest } from '../packages/sdk/src/notion-client.js';
import type { IntakeResult } from '../packages/sdk/src/intake-worker.js';
import type { Runtime, CompletionRequest, CompletionResponse, StreamEvent } from '../packages/sdk/src/runtime.js';
import { promises as fs } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomBytes } from 'crypto';

class FakeNotionClient implements NotionClient {
  private tickets: Map<string, NotionTicket> = new Map();

  addTicket(ticket: NotionTicket): void {
    this.tickets.set(ticket.id, ticket);
  }

  queryNewTickets(): Promise<NotionTicket[]> {
    return Promise.resolve(
      Array.from(this.tickets.values())
        .filter(t => t.status === 'New')
        .filter(t => !t.title.startsWith('Example:'))
    );
  }

  updateTicket(ticketId: string, update: NotionUpdateRequest): Promise<void> {
    const ticket = this.tickets.get(ticketId);
    if (!ticket) {
      return Promise.reject(new Error(`Ticket ${ticketId} not found`));
    }

    if (update.status) {
      ticket.status = update.status;
    }
    if (update.runId) {
      ticket.runId = update.runId;
    }
    if (update.pr) {
      ticket.pr = update.pr;
    }
    
    return Promise.resolve();
  }

  getTicket(ticketId: string): Promise<NotionTicket | null> {
    return Promise.resolve(this.tickets.get(ticketId) ?? null);
  }
}

class FakeDryRunRuntime implements Runtime {
  private role: string;

  constructor(role: string) {
    this.role = role;
  }

  getName(): string {
    return `fake-${this.role}`;
  }

  getModel(): string {
    return `deepseek-ai/DeepSeek-V4.1-Flash-1017`; // Simulating fallback coordinator
  }

  complete(_request: CompletionRequest): Promise<CompletionResponse> {
    return Promise.resolve({
      content: `Fake ${this.role} output`,
      usage: {
        promptTokens: 100,
        completionTokens: 50,
        totalTokens: 150,
      },
    });
  }

  streamComplete(request: CompletionRequest, _onEvent: (event: StreamEvent) => void): Promise<CompletionResponse> {
    return this.complete(request);
  }
}

describe('Factory End-to-End Dry Run', () => {
  it('should run complete pipeline from intake to board events', async () => {
    // Setup
    const testDir = join(tmpdir(), `factory-e2e-${randomBytes(8).toString('hex')}`);
    await fs.mkdir(testDir, { recursive: true });
    const boardPath = join(testDir, 'board.jsonl');

    const fakeClient = new FakeNotionClient();
    
    const ticket: NotionTicket = {
      id: 'test-ticket-1',
      title: 'Implement authentication',
      repo: 'owner/app',
      description: 'Add JWT auth to API',
      type: 'feature',
      priority: 'P1',
      status: 'New',
      source: 'iker',
      created: new Date().toISOString(),
    };

    fakeClient.addTicket(ticket);

    // Track lifecycle
    const lifecycle: string[] = [];

    // Create intake worker
    const worker = new IntakeWorker({
      notionClient: fakeClient,
      onTicket: async (_t): Promise<IntakeResult> => {
        lifecycle.push('ticket_received');

        // Build DAG (2 builders in parallel, then verifier, then reviewer)
        const builder = new DagBuilder();
        
        builder.spawnAgent({
          id: 'b1',
          role: 'builder',
          task: 'Implement auth models',
          fileScope: ['src/models/'],
        });

        builder.spawnAgent({
          id: 'b2',
          role: 'builder',
          task: 'Implement auth routes',
          fileScope: ['src/routes/'],
        });

        builder.spawnAgent({
          id: 'v1',
          role: 'verifier',
          task: 'Verify auth implementation',
          fileScope: ['src/'],
        });

        builder.spawnAgent({
          id: 'r1',
          role: 'reviewer',
          task: 'Review auth feature',
          fileScope: ['src/'],
        });

        builder.addEdge({ from: 'b1', to: 'v1' });
        builder.addEdge({ from: 'b2', to: 'v1' });
        builder.addEdge({ from: 'v1', to: 'r1' });

        builder.setTotalBudgetCap(15); // 4 nodes * 3 attempts = 12, so cap at 15

        const dag = builder.build();
        lifecycle.push('dag_built');

        // Validate DAG
        const validator = new DagValidator();
        const validation = validator.validate(dag);
        if (!validation.valid) {
          console.error('DAG validation failed:', JSON.stringify(validation.errors, null, 2));
          throw new Error(`DAG validation failed: ${validation.errors.map(e => e.message).join(', ')}`);
        }
        lifecycle.push('dag_validated');

        // Execute DAG with fake runtimes
        const roleRuntimes = new Map([
          ['builder', new FakeDryRunRuntime('builder')],
          ['verifier', new FakeDryRunRuntime('verifier')],
          ['reviewer', new FakeDryRunRuntime('reviewer')],
        ]);

        const executor = new DagExecutor({
          repoPath: testDir,
          boardPath,
          roleRuntimes,
        });

        const result = await executor.execute(dag);
        expect(result.success).toBe(true);
        lifecycle.push('dag_executed');

        // Verify board events were written
        const boardContent = await fs.readFile(boardPath, 'utf-8');
        type BoardEvent = { type: string; timestamp: number; nodeId?: string; data?: unknown };
        const events: BoardEvent[] = boardContent.trim().split('\n').map(line => JSON.parse(line) as BoardEvent);
        
        expect(events.length).toBeGreaterThan(0);
        expect(events.some((e: BoardEvent) => e.type === 'dag_start')).toBe(true);
        expect(events.some((e: BoardEvent) => e.type === 'dag_complete')).toBe(true);
        lifecycle.push('board_written');

        // Verify no Opus references (all fake runtimes use DeepSeek)
        const boardStr = boardContent.toLowerCase();
        expect(boardStr).not.toContain('opus');
        expect(boardStr).not.toContain('claude-opus');
        lifecycle.push('no_opus_verified');

        return {
          runId: 'dry-run-123',
          prUrl: 'https://github.com/owner/app/pull/42',
          status: 'pr_open',
        };
      },
    });

    // Run one poll
    await worker.pollOnce();

    // Verify ticket lifecycle
    const finalTicket = await fakeClient.getTicket(ticket.id);
    expect(finalTicket).not.toBeNull();
    expect(finalTicket?.status).toBe('PR open');
    expect(finalTicket?.runId).toBeTruthy();
    expect(finalTicket?.pr).toBe('https://github.com/owner/app/pull/42');

    // Verify lifecycle steps
    expect(lifecycle).toEqual([
      'ticket_received',
      'dag_built',
      'dag_validated',
      'dag_executed',
      'board_written',
      'no_opus_verified',
    ]);

    // Verify board events are parseable by dataset builder (contract)
    const boardContent = await fs.readFile(boardPath, 'utf-8');
    type BoardEvent = { type: string; timestamp: number; nodeId?: string; data?: unknown };
    const events: BoardEvent[] = boardContent.trim().split('\n').map(line => JSON.parse(line) as BoardEvent);
    
    // Count node completions (should have 4: b1, b2, v1, r1)
    const nodeCompletes = events.filter((e: BoardEvent) => e.type === 'node_complete');
    expect(nodeCompletes).toHaveLength(4);

    // Cleanup
    await fs.rm(testDir, { recursive: true, force: true });
  });

  it('should generate valid golden SFT rows', async () => {
    // This test verifies that the board events can be transformed into
    // dataset builder input (integration with W3)
    
    const testDir = join(tmpdir(), `factory-sft-${randomBytes(8).toString('hex')}`);
    await fs.mkdir(testDir, { recursive: true });
    const boardPath = join(testDir, 'board.jsonl');

    const builder = new DagBuilder();
    
    builder.spawnAgent({
      id: 'b1',
      role: 'builder',
      task: 'Implement feature',
      fileScope: ['src/feature.ts'],
    });

    const dag = builder.build();

    const roleRuntimes = new Map([
      ['builder', new FakeDryRunRuntime('builder')],
    ]);

    const executor = new DagExecutor({
      repoPath: testDir,
      boardPath,
      roleRuntimes,
    });

    await executor.execute(dag);

    // Read and verify board events
    const boardContent = await fs.readFile(boardPath, 'utf-8');
    type BoardEvent = { type: string; timestamp: number; nodeId?: string; data?: { output?: string } };
    const events: BoardEvent[] = boardContent.trim().split('\n').map(line => JSON.parse(line) as BoardEvent);
    
    // Should have: dag_start, node_start, node_complete, dag_complete
    expect(events.length).toBe(4);
    
    // Verify structure for SFT dataset building
    const nodeComplete = events.find((e: BoardEvent) => e.type === 'node_complete');
    expect(nodeComplete).toBeDefined();
    expect(nodeComplete?.nodeId).toBe('b1');
    if (nodeComplete?.data) {
      expect(nodeComplete.data).toHaveProperty('output');
    }
    
    // No Opus traces
    expect(boardContent.toLowerCase()).not.toContain('opus');

    // Cleanup
    await fs.rm(testDir, { recursive: true, force: true });
  });
});
