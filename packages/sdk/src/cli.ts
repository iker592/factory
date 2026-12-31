#!/usr/bin/env node
/**
 * Factory CLI - run dry-run tests and other commands
 */

import { DagBuilder, DagValidator, DagExecutor } from './index.js';
import type { Runtime, CompletionRequest, CompletionResponse, StreamEvent } from './index.js';
import { promises as fs } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomBytes } from 'crypto';

class FakeCLIRuntime implements Runtime {
  private role: string;

  constructor(role: string) {
    this.role = role;
  }

  getName(): string {
    return `fake-${this.role}`;
  }

  getModel(): string {
    return `deepseek-ai/DeepSeek-V4.1-Flash-1214:together`;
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

async function runDryRun(): Promise<void> {
  console.log('🏭 Factory Dry Run\n');
  console.log('Building DAG...');

  const builder = new DagBuilder();
  
  builder.spawnAgent({
    id: 'b1',
    role: 'builder',
    task: 'Implement feature',
    fileScope: ['src/feature.ts'],
  });

  builder.spawnAgent({
    id: 'b2',
    role: 'builder',
    task: 'Add tests',
    fileScope: ['tests/feature.test.ts'],
  });

  builder.spawnAgent({
    id: 'v1',
    role: 'verifier',
    task: 'Verify implementation',
    fileScope: ['src/', 'tests/'],
  });

  builder.spawnAgent({
    id: 'r1',
    role: 'reviewer',
    task: 'Review changes',
    fileScope: ['src/', 'tests/'],
  });

  builder.addEdge({ from: 'b1', to: 'v1' });
  builder.addEdge({ from: 'b2', to: 'v1' });
  builder.addEdge({ from: 'v1', to: 'r1' });
  builder.setTotalBudgetCap(15);

  const dag = builder.build();
  console.log(`✓ DAG built: ${dag.nodes.length} nodes, ${dag.edges.length} edges\n`);

  console.log('Validating DAG...');
  const validator = new DagValidator();
  const validation = validator.validate(dag);
  
  if (!validation.valid) {
    console.error('✗ Validation failed:');
    for (const error of validation.errors) {
      console.error(`  - ${error.message}`);
    }
    process.exit(1);
  }
  console.log('✓ DAG validated\n');

  const testDir = join(tmpdir(), `factory-dry-run-${randomBytes(8).toString('hex')}`);
  await fs.mkdir(testDir, { recursive: true });
  const boardPath = join(testDir, 'board.jsonl');

  console.log('Executing DAG with fake runtimes...');
  const roleRuntimes = new Map([
    ['builder', new FakeCLIRuntime('builder')],
    ['verifier', new FakeCLIRuntime('verifier')],
    ['reviewer', new FakeCLIRuntime('reviewer')],
  ]);

  const executor = new DagExecutor({
    repoPath: testDir,
    boardPath,
    roleRuntimes,
  });

  const result = await executor.execute(dag);
  
  if (!result.success) {
    console.error('✗ Execution failed\n');
    process.exit(1);
  }
  
  console.log('✓ DAG executed successfully\n');

  const boardContent = await fs.readFile(boardPath, 'utf-8');
  type BoardEvent = { type: string; timestamp: number; nodeId?: string; data?: unknown };
  const events: BoardEvent[] = boardContent.trim().split('\n').map(line => JSON.parse(line) as BoardEvent);
  
  console.log('Board Events:');
  console.log(`  Total events: ${events.length}`);
  console.log(`  Node completions: ${events.filter((e: BoardEvent) => e.type === 'node_complete').length}`);
  console.log(`  Node failures: ${events.filter((e: BoardEvent) => e.type === 'node_failed').length}`);
  
  const opusReferences = boardContent.toLowerCase().includes('opus');
  console.log(`  Opus references: ${opusReferences ? 'YES (FAIL)' : 'NO (PASS)'}\n`);

  console.log(`📊 Board events written to: ${boardPath}`);
  console.log('✅ Dry run complete!\n');
  
  // Cleanup
  await fs.rm(testDir, { recursive: true, force: true });
}

async function main(): Promise<void> {
  const command = process.argv[2];

  if (command === 'run' && process.argv[3] === '--dry-run') {
    await runDryRun();
  } else {
    console.log('Factory CLI\n');
    console.log('Usage:');
    console.log('  factory run --dry-run    Run end-to-end dry-run test');
    console.log('');
    process.exit(0);
  }
}

main().catch((error) => {
  console.error('Error:', error);
  process.exit(1);
});
