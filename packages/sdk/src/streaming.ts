/**
 * Event streaming system for board/transcript store
 */

import { promises as fs } from 'fs';
import { dirname } from 'path';
import type { StreamEvent } from './runtime.js';

export interface TranscriptEntry {
  agentId: string;
  timestamp: number;
  event: StreamEvent;
}

/**
 * Stream writer for persisting events to board/transcript store
 */
export class StreamWriter {
  private streamPath: string;
  private agentId: string;

  constructor(streamPath: string, agentId: string) {
    this.streamPath = streamPath;
    this.agentId = agentId;
  }

  /**
   * Write a single event to the stream
   */
  async writeEvent(event: StreamEvent): Promise<void> {
    const entry: TranscriptEntry = {
      agentId: this.agentId,
      timestamp: event.timestamp,
      event,
    };

    await fs.mkdir(dirname(this.streamPath), { recursive: true });
    const line = JSON.stringify(entry) + '\n';
    await fs.appendFile(this.streamPath, line, 'utf-8');
  }

  /**
   * Write multiple events in a batch
   */
  async writeBatch(events: StreamEvent[]): Promise<void> {
    if (events.length === 0) return;

    await fs.mkdir(dirname(this.streamPath), { recursive: true });
    const lines = events.map(event => {
      const entry: TranscriptEntry = {
        agentId: this.agentId,
        timestamp: event.timestamp,
        event,
      };
      return JSON.stringify(entry) + '\n';
    }).join('');

    await fs.appendFile(this.streamPath, lines, 'utf-8');
  }
}

/**
 * Stream reader for reading events from transcript store
 */
export class StreamReader {
  private streamPath: string;

  constructor(streamPath: string) {
    this.streamPath = streamPath;
  }

  /**
   * Read all events from the stream
   */
  async readAll(): Promise<TranscriptEntry[]> {
    try {
      const content = await fs.readFile(this.streamPath, 'utf-8');
      const lines = content.trim().split('\n').filter(l => l.length > 0);
      return lines.map(line => JSON.parse(line) as TranscriptEntry);
    } catch {
      return [];
    }
  }

  /**
   * Read events for a specific agent
   */
  async readForAgent(agentId: string): Promise<TranscriptEntry[]> {
    const all = await this.readAll();
    return all.filter(entry => entry.agentId === agentId);
  }

  /**
   * Read events within a time range
   */
  async readRange(startTime: number, endTime: number): Promise<TranscriptEntry[]> {
    const all = await this.readAll();
    return all.filter(entry => entry.timestamp >= startTime && entry.timestamp <= endTime);
  }
}
