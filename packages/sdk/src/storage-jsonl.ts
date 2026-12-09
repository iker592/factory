/**
 * JSONL implementation of storage interfaces for local development and tests.
 */

import { promises as fs } from 'node:fs';
import { dirname } from 'node:path';
import type { BoardEvent, EventSink, StreamChunk, TranscriptStore } from './storage.js';

export class JsonlEventSink implements EventSink {
  constructor(private readonly path: string) {}

  async append(event: BoardEvent): Promise<void> {
    await fs.mkdir(dirname(this.path), { recursive: true });
    const line = JSON.stringify(event) + '\n';
    await fs.appendFile(this.path, line, 'utf-8');
  }

  async read(runId: string, fromSeq = 0): Promise<BoardEvent[]> {
    try {
      const content = await fs.readFile(this.path, 'utf-8');
      const lines = content.trim().split('\n').filter(Boolean);
      return lines
        .map(line => JSON.parse(line) as BoardEvent)
        .filter(e => e.runId === runId && e.seq >= fromSeq);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
  }
}

export class JsonlTranscriptStore implements TranscriptStore {
  constructor(private readonly basePath: string) {}

  private chunkPath(runId: string, nodeId: string): string {
    return `${this.basePath}/${runId}/${nodeId}/chunks.jsonl`;
  }

  private resultPath(runId: string, nodeId: string): string {
    return `${this.basePath}/${runId}/${nodeId}/result.json`;
  }

  async putChunk(chunk: StreamChunk): Promise<void> {
    const path = this.chunkPath(chunk.runId, chunk.nodeId);
    await fs.mkdir(dirname(path), { recursive: true });
    const line = JSON.stringify(chunk) + '\n';
    await fs.appendFile(path, line, 'utf-8');
  }

  async getChunks(runId: string, nodeId: string): Promise<StreamChunk[]> {
    try {
      const content = await fs.readFile(this.chunkPath(runId, nodeId), 'utf-8');
      return content.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as StreamChunk);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
  }

  async putResult(runId: string, nodeId: string, result: unknown): Promise<void> {
    const path = this.resultPath(runId, nodeId);
    await fs.mkdir(dirname(path), { recursive: true });
    await fs.writeFile(path, JSON.stringify(result, null, 2), 'utf-8');
  }

  async getResult(runId: string, nodeId: string): Promise<unknown> {
    try {
      const content = await fs.readFile(this.resultPath(runId, nodeId), 'utf-8');
      return JSON.parse(content);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }
}
