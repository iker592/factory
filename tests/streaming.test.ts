import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'fs';
import { join } from 'path';
import { StreamWriter, StreamReader } from '../packages/sdk/src/streaming.js';
import type { TokenEvent } from '../packages/sdk/src/runtime.js';

describe('Streaming', () => {
  const testDir = join(process.cwd(), '.test-streams');
  const streamPath = join(testDir, 'test-stream.jsonl');

  beforeEach(async () => {
    await fs.mkdir(testDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(testDir, { recursive: true, force: true });
  });

  describe('StreamWriter', () => {
    it('should write single event to stream', async () => {
      const writer = new StreamWriter(streamPath, 'agent-1');

      const event: TokenEvent = {
        type: 'token',
        timestamp: Date.now(),
        data: {
          token: 'hello',
          index: 0,
        },
      };

      await writer.writeEvent(event);

      const content = await fs.readFile(streamPath, 'utf-8');
      const lines = content.trim().split('\n');
      
      expect(lines.length).toBe(1);
      
      const entry = JSON.parse(lines[0]!) as { 
        agentId: string; 
        event: { type: string; data: { token: string } } 
      };
      expect(entry.agentId).toBe('agent-1');
      expect(entry.event.type).toBe('token');
      expect(entry.event.data.token).toBe('hello');
    });

    it('should write multiple events', async () => {
      const writer = new StreamWriter(streamPath, 'agent-1');

      const events = [
        {
          type: 'token' as const,
          timestamp: Date.now(),
          data: { token: 'hello', index: 0 },
        },
        {
          type: 'token' as const,
          timestamp: Date.now(),
          data: { token: ' world', index: 1 },
        },
      ];

      for (const event of events) {
        await writer.writeEvent(event);
      }

      const content = await fs.readFile(streamPath, 'utf-8');
      const lines = content.trim().split('\n');
      
      expect(lines.length).toBe(2);
    });

    it('should write batch of events efficiently', async () => {
      const writer = new StreamWriter(streamPath, 'agent-1');

      const events = [
        {
          type: 'token' as const,
          timestamp: Date.now(),
          data: { token: 'a', index: 0 },
        },
        {
          type: 'token' as const,
          timestamp: Date.now(),
          data: { token: 'b', index: 1 },
        },
        {
          type: 'token' as const,
          timestamp: Date.now(),
          data: { token: 'c', index: 2 },
        },
      ];

      await writer.writeBatch(events);

      const content = await fs.readFile(streamPath, 'utf-8');
      const lines = content.trim().split('\n');
      
      expect(lines.length).toBe(3);
    });

    it('should append to existing stream', async () => {
      const writer = new StreamWriter(streamPath, 'agent-1');

      await writer.writeEvent({
        type: 'token',
        timestamp: Date.now(),
        data: { token: 'first', index: 0 },
      });

      await writer.writeEvent({
        type: 'token',
        timestamp: Date.now(),
        data: { token: 'second', index: 1 },
      });

      const content = await fs.readFile(streamPath, 'utf-8');
      const lines = content.trim().split('\n');
      
      expect(lines.length).toBe(2);
      
      type Entry = { event: { data: { token: string } } };
      expect((JSON.parse(lines[0]!) as Entry).event.data.token).toBe('first');
      expect((JSON.parse(lines[1]!) as Entry).event.data.token).toBe('second');
    });
  });

  describe('StreamReader', () => {
    it('should read all events from stream', async () => {
      const writer = new StreamWriter(streamPath, 'agent-1');
      
      await writer.writeBatch([
        {
          type: 'token',
          timestamp: 1000,
          data: { token: 'a', index: 0 },
        },
        {
          type: 'token',
          timestamp: 2000,
          data: { token: 'b', index: 1 },
        },
      ]);

      const reader = new StreamReader(streamPath);
      const entries = await reader.readAll();

      expect(entries.length).toBe(2);
      expect(entries[0]!.agentId).toBe('agent-1');
      expect(entries[0]!.timestamp).toBe(1000);
      expect(entries[1]!.timestamp).toBe(2000);
    });

    it('should filter events by agent ID', async () => {
      const writer1 = new StreamWriter(streamPath, 'agent-1');
      const writer2 = new StreamWriter(streamPath, 'agent-2');

      await writer1.writeEvent({
        type: 'token',
        timestamp: 1000,
        data: { token: 'a', index: 0 },
      });

      await writer2.writeEvent({
        type: 'token',
        timestamp: 2000,
        data: { token: 'b', index: 0 },
      });

      await writer1.writeEvent({
        type: 'token',
        timestamp: 3000,
        data: { token: 'c', index: 1 },
      });

      const reader = new StreamReader(streamPath);
      const agent1Events = await reader.readForAgent('agent-1');
      const agent2Events = await reader.readForAgent('agent-2');

      expect(agent1Events.length).toBe(2);
      expect(agent2Events.length).toBe(1);
    });

    it('should filter events by time range', async () => {
      const writer = new StreamWriter(streamPath, 'agent-1');

      await writer.writeBatch([
        {
          type: 'token',
          timestamp: 1000,
          data: { token: 'a', index: 0 },
        },
        {
          type: 'token',
          timestamp: 2000,
          data: { token: 'b', index: 1 },
        },
        {
          type: 'token',
          timestamp: 3000,
          data: { token: 'c', index: 2 },
        },
      ]);

      const reader = new StreamReader(streamPath);
      const rangeEvents = await reader.readRange(1500, 2500);

      expect(rangeEvents.length).toBe(1);
      expect(rangeEvents[0]!.timestamp).toBe(2000);
    });

    it('should return empty array for non-existent stream', async () => {
      const reader = new StreamReader(join(testDir, 'nonexistent.jsonl'));
      const entries = await reader.readAll();

      expect(entries).toEqual([]);
    });
  });

  describe('Integration', () => {
    it('should handle multiple agents writing to same stream', async () => {
      const writer1 = new StreamWriter(streamPath, 'builder-1');
      const writer2 = new StreamWriter(streamPath, 'verifier-1');
      const writer3 = new StreamWriter(streamPath, 'reviewer-1');

      await writer1.writeEvent({
        type: 'token',
        timestamp: Date.now(),
        data: { token: 'build', index: 0 },
      });

      await writer2.writeEvent({
        type: 'check_result',
        timestamp: Date.now(),
        data: { passed: true, output: 'All checks passed' },
      });

      await writer3.writeEvent({
        type: 'usage',
        timestamp: Date.now(),
        data: { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
      });

      const reader = new StreamReader(streamPath);
      const allEntries = await reader.readAll();

      expect(allEntries.length).toBe(3);
      
      const agentIds = new Set(allEntries.map(e => e.agentId));
      expect(agentIds.size).toBe(3);
      expect(agentIds.has('builder-1')).toBe(true);
      expect(agentIds.has('verifier-1')).toBe(true);
      expect(agentIds.has('reviewer-1')).toBe(true);
    });
  });
});
