import { describe, it, expect } from 'vitest';
import { generateSampleBoardEvents } from '../packages/sdk/src/board-event-schema.js';
import { promises as fs } from 'fs';
import { join } from 'path';

describe('Board Event Schema', () => {
  it('should generate valid board events for W3 dataset builder', async () => {
    const events = generateSampleBoardEvents();
    
    expect(events.length).toBeGreaterThan(0);
    
    // Verify structure
    for (const event of events) {
      expect(event.timestamp).toBeTypeOf('number');
      expect(event.type).toBeTypeOf('string');
      expect([
        'run_start', 'run_done',
        'node_start', 'node_complete', 'node_failed',
        'dag_start', 'dag_complete', 'dag_failed',
        'check_start', 'check_complete', 'check_failed',
        'agent_message', 'model_call'
      ]).toContain(event.type);
    }
    
    // Write fixture for Python tests
    const fixturePath = join(process.cwd(), 'fixtures', 'board-events.jsonl');
    const lines = events.map(e => JSON.stringify(e)).join('\n');
    await fs.writeFile(fixturePath, lines + '\n', 'utf-8');
    
    // Verify fixture is readable
    const content = await fs.readFile(fixturePath, 'utf-8');
    type BoardEvent = { type: string; timestamp: number; nodeId?: string; data?: unknown };
    const readEvents: BoardEvent[] = content.trim().split('\n').map(line => JSON.parse(line) as BoardEvent);
    expect(readEvents).toHaveLength(events.length);
  });
});
