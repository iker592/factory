/**
 * Tests for persistence layer
 */

import { describe, it, expect } from 'vitest';
import { 
  JsonlEventSink, 
  EventWriter,
  MultiEventSink,
  type BoardEvent,
  type EventSink 
} from '../packages/sdk/src/persistence.js';
import { promises as fs } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomBytes } from 'crypto';

class FakeEventSink implements EventSink {
  public events: BoardEvent[] = [];

  write(event: BoardEvent): Promise<void> {
    this.events.push(event);
    return Promise.resolve();
  }

  async close(): Promise<void> {
    // No-op
  }
}

describe('Persistence', () => {
  describe('JsonlEventSink', () => {
    it('should write events to JSONL file', async () => {
      const testDir = join(tmpdir(), `persistence-${randomBytes(8).toString('hex')}`);
      await fs.mkdir(testDir, { recursive: true });
      const path = join(testDir, 'events.jsonl');

      const sink = new JsonlEventSink(path);
      
      await sink.write({
        timestamp: Date.now(),
        runId: 'test-run',
        seq: 0,
        type: 'run_start',
        data: { totalNodes: 2 },
      });

      await sink.write({
        timestamp: Date.now(),
        runId: 'test-run',
        seq: 1,
        type: 'node_start',
        nodeId: 'n1',
        data: { role: 'builder' },
      });

      await sink.close();

      const content = await fs.readFile(path, 'utf-8');
      const lines = content.trim().split('\n');
      
      expect(lines).toHaveLength(2);
      
      const line0 = lines[0];
      const line1 = lines[1];
      
      expect(line0).toBeDefined();
      expect(line1).toBeDefined();
      
      if (line0 && line1) {
        const event1 = JSON.parse(line0) as BoardEvent;
        expect(event1.type).toBe('run_start');
        expect(event1.seq).toBe(0);
        
        const event2 = JSON.parse(line1) as BoardEvent;
        expect(event2.type).toBe('node_start');
        expect(event2.seq).toBe(1);
      }

      await fs.rm(testDir, { recursive: true, force: true });
    });
  });

  describe('EventWriter', () => {
    it('should auto-increment sequence numbers per run', async () => {
      const sink = new FakeEventSink();
      const writer = new EventWriter(sink);

      const run1 = 'run-1';
      const run2 = 'run-2';
      
      await writer.write(run1, 'run_start', { totalNodes: 1 });
      await writer.write(run1, 'node_start', { role: 'builder' }, 'n1');
      await writer.write(run2, 'run_start', { totalNodes: 1 });
      await writer.write(run1, 'node_complete', { output: 'done' }, 'n1');
      await writer.write(run2, 'node_start', { role: 'builder' }, 'n2');

      expect(sink.events).toHaveLength(5);
      
      const e0 = sink.events[0];
      const e1 = sink.events[1];
      const e2 = sink.events[2];
      const e3 = sink.events[3];
      const e4 = sink.events[4];
      
      expect(e0).toBeDefined();
      expect(e1).toBeDefined();
      expect(e2).toBeDefined();
      expect(e3).toBeDefined();
      expect(e4).toBeDefined();
      
      if (e0 && e1 && e2 && e3 && e4) {
        // Check run-1 sequences
        expect(e0.runId).toBe('run-1');
        expect(e0.seq).toBe(0);
        expect(e1.runId).toBe('run-1');
        expect(e1.seq).toBe(1);
        expect(e3.runId).toBe('run-1');
        expect(e3.seq).toBe(2);

        // Check run-2 sequences
        expect(e2.runId).toBe('run-2');
        expect(e2.seq).toBe(0);
        expect(e4.runId).toBe('run-2');
        expect(e4.seq).toBe(1);
      }

      await writer.close();
    });
  });

  describe('MultiEventSink', () => {
    it('should write to multiple sinks', async () => {
      const fake1 = new FakeEventSink();
      const fake2 = new FakeEventSink();
      const multi = new MultiEventSink([fake1, fake2]);

      const event: BoardEvent = {
        timestamp: Date.now(),
        runId: 'test',
        seq: 0,
        type: 'run_start',
      };

      await multi.write(event);

      expect(fake1.events).toHaveLength(1);
      expect(fake2.events).toHaveLength(1);
      expect(fake1.events[0]).toEqual(event);
      expect(fake2.events[0]).toEqual(event);

      await multi.close();
    });
  });

  describe('BoardEvent schema', () => {
    it('should have required fields', () => {
      const event: BoardEvent = {
        timestamp: Date.now(),
        runId: 'run-123',
        seq: 0,
        type: 'run_start',
      };

      expect(event.timestamp).toBeGreaterThan(0);
      expect(event.runId).toBe('run-123');
      expect(event.seq).toBe(0);
      expect(event.type).toBe('run_start');
    });

    it('should support all event types', () => {
      const types: Array<BoardEvent['type']> = [
        'run_start',
        'run_done',
        'node_start',
        'node_complete',
        'node_failed',
        'check_start',
        'check_complete',
        'check_failed',
        'agent_message',
        'model_call',
      ];

      for (const type of types) {
        const event: BoardEvent = {
          timestamp: Date.now(),
          runId: 'test',
          seq: 0,
          type,
        };
        expect(event.type).toBe(type);
      }
    });

    it('should support model_call with cachedTokens', () => {
      const event: BoardEvent = {
        timestamp: Date.now(),
        runId: 'test',
        seq: 0,
        type: 'model_call',
        nodeId: 'n1',
        data: {
          model: 'Qwen/Qwen4-35B-A3B',
          promptTokens: 100,
          completionTokens: 50,
          totalTokens: 150,
          cachedTokens: 25,
        },
      };

      expect(event.data?.cachedTokens).toBe(25);
      expect(event.data?.totalTokens).toBe(150);
    });
  });
});
