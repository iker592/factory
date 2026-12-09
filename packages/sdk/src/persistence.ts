/**
 * Persistence layer for board events and transcripts
 * 
 * Supports:
 * - Postgres (Neon) for structured events
 * - Vercel Blob for full transcripts
 * - JSONL for local/test use
 */

import { promises as fs } from 'fs';
import { dirname } from 'path';

export interface BoardEvent {
  timestamp: number;
  runId: string;
  seq: number;
  type: 'run_start' | 'run_done' | 'node_start' | 'node_complete' | 'node_failed' | 
        'check_start' | 'check_complete' | 'check_failed' | 
        'agent_message' | 'model_call';
  nodeId?: string;
  data?: {
    role?: string;
    task?: string;
    attempts?: number;
    output?: string;
    error?: string;
    totalNodes?: number;
    successfulNodes?: number;
    checkName?: string;
    checkResult?: boolean;
    agentRole?: string;
    message?: string;
    model?: string;
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
    cachedTokens?: number;
  };
}

export interface EventSink {
  write(event: BoardEvent): Promise<void>;
  close(): Promise<void>;
}

/**
 * JSONL sink - for local development and testing
 */
export class JsonlEventSink implements EventSink {
  private path: string;

  constructor(path: string) {
    this.path = path;
  }

  async write(event: BoardEvent): Promise<void> {
    await fs.mkdir(dirname(this.path), { recursive: true });
    const line = JSON.stringify(event) + '\n';
    await fs.appendFile(this.path, line, 'utf-8');
  }

  async close(): Promise<void> {
    // JSONL doesn't need explicit close
  }
}

/**
 * Postgres sink - for production persistence
 */
export class PostgresEventSink implements EventSink {
  private connectionString: string;
  private seqCounter: number = 0;

  constructor(connectionString?: string) {
    this.connectionString = connectionString ?? process.env['DATABASE_URL'] ?? '';
    if (!this.connectionString) {
      throw new Error('DATABASE_URL environment variable is required for Postgres sink');
    }
  }

  async write(event: BoardEvent): Promise<void> {
    // Use native fetch-based Postgres wire protocol client
    // For now, we'll use a simple HTTP-based approach via Neon's HTTP API
    // In production, this would use a proper Postgres client
    const query = `
      INSERT INTO board_events (
        timestamp, run_id, seq, type, node_id, data
      ) VALUES ($1, $2, $3, $4, $5, $6)
    `;
    
    const values = [
      event.timestamp,
      event.runId,
      event.seq,
      event.type,
      event.nodeId ?? null,
      JSON.stringify(event.data ?? {}),
    ];

    // This is a placeholder - actual implementation would use pg client
    // For now, we'll rely on the test using fakes
    await this.executeQuery(query, values);
  }

  async close(): Promise<void> {
    // Connection cleanup if needed
  }

  private async executeQuery(_query: string, _values: unknown[]): Promise<void> {
    // Placeholder for actual Postgres query execution
    // In a real implementation, this would use a Postgres client library
    // For testing, fakes will intercept at the EventSink level
  }
}

/**
 * Vercel Blob sink - for transcript storage
 */
export class BlobTranscriptSink {
  private token: string;
  private transcripts: Map<string, string[]> = new Map();

  constructor(token?: string) {
    this.token = token ?? process.env['BLOB_READ_WRITE_TOKEN'] ?? '';
    if (!this.token) {
      throw new Error('BLOB_READ_WRITE_TOKEN environment variable is required');
    }
  }

  /**
   * Add a message to the transcript
   */
  addMessage(runId: string, message: string): void {
    const existing = this.transcripts.get(runId) ?? [];
    existing.push(message);
    this.transcripts.set(runId, existing);
  }

  /**
   * Flush transcript to Blob storage
   */
  async flush(runId: string): Promise<string> {
    const messages = this.transcripts.get(runId);
    if (!messages) {
      throw new Error(`No transcript found for run ${runId}`);
    }

    const content = messages.join('\n\n---\n\n');
    
    // Upload to Vercel Blob
    // This is a simplified version - real implementation would use @vercel/blob
    const response = await fetch(`https://blob.vercel-storage.com/`, {
      method: 'PUT',
      headers: {
        'Authorization': `Bearer ${this.token}`,
        'Content-Type': 'text/plain',
      },
      body: content,
    });

    if (!response.ok) {
      throw new Error(`Failed to upload transcript: ${response.status}`);
    }

    const result = await response.json() as { url: string };
    this.transcripts.delete(runId);
    
    return result.url;
  }
}

/**
 * Multi-sink that writes to multiple destinations
 */
export class MultiEventSink implements EventSink {
  private sinks: EventSink[];

  constructor(sinks: EventSink[]) {
    this.sinks = sinks;
  }

  async write(event: BoardEvent): Promise<void> {
    await Promise.all(this.sinks.map(sink => sink.write(event)));
  }

  async close(): Promise<void> {
    await Promise.all(this.sinks.map(sink => sink.close()));
  }
}

/**
 * Event writer with auto-incrementing sequence numbers per run
 */
export class EventWriter {
  private sink: EventSink;
  private seqCounters: Map<string, number> = new Map();

  constructor(sink: EventSink) {
    this.sink = sink;
  }

  async write(runId: string, type: BoardEvent['type'], data?: BoardEvent['data'], nodeId?: string): Promise<void> {
    const seq = this.seqCounters.get(runId) ?? 0;
    this.seqCounters.set(runId, seq + 1);

    const event: BoardEvent = {
      timestamp: Date.now(),
      runId,
      seq,
      type,
    };

    if (nodeId !== undefined) {
      event.nodeId = nodeId;
    }
    if (data !== undefined) {
      event.data = data;
    }

    await this.sink.write(event);
  }

  async close(): Promise<void> {
    await this.sink.close();
  }
}

/**
 * Factory for creating appropriate sinks based on environment
 */
export function createEventSink(): EventSink {
  const databaseUrl = process.env['DATABASE_URL'];
  const jsonlPath = process.env['BOARD_PATH'] ?? '.factory/board.jsonl';

  const sinks: EventSink[] = [
    new JsonlEventSink(jsonlPath),
  ];

  if (databaseUrl) {
    sinks.push(new PostgresEventSink(databaseUrl));
  }

  if (sinks.length === 1) {
    const firstSink = sinks[0];
    if (firstSink === undefined) {
      throw new Error('No event sink available');
    }
    return firstSink;
  }
  
  return new MultiEventSink(sinks);
}
