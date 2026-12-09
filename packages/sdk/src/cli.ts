#!/usr/bin/env node
/**
 * Factory CLI - run dry-run tests and other commands
 */

import { DagBuilder, DagValidator, DagExecutor, RuntimeFactory } from './index.js';
import { IntakeWorker, RealNotionClient } from './index.js';
import type { Runtime, CompletionRequest, CompletionResponse, StreamEvent } from './index.js';
import type { NotionTicket, IntakeResult } from './index.js';
import { EventWriter, createEventSink } from './persistence.js';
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
    return `deepseek-ai/DeepSeek-V4.1-Flash-1017`;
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

async function runProduction(): Promise<void> {
  console.log('🏭 Factory Production Run\n');

  // Validate required environment variables
  const requiredVars = [
    'NOTION_TOKEN',
    'NOTION_TICKETS_DATABASE_ID', 
    'HF_TOKEN',
    'DATABASE_URL',
    'BLOB_READ_WRITE_TOKEN',
  ];

  const missing = requiredVars.filter(v => !process.env[v]);
  if (missing.length > 0) {
    console.error(`❌ Missing required environment variables: ${missing.join(', ')}`);
    process.exit(1);
  }

  // Create event sink
  const sink = createEventSink();
  const eventWriter = new EventWriter(sink);

  // Create Notion client
  const notionClient = new RealNotionClient();

  console.log('📋 Polling Notion for new tickets...\n');

  // Create intake worker
  const worker = new IntakeWorker({
    notionClient,
    onTicket: async (ticket: NotionTicket): Promise<IntakeResult> => {
      const runId = `run-${Date.now()}-${ticket.id.slice(0, 8)}`;
      console.log(`\n🎫 Processing ticket: ${ticket.title} (${runId})`);

      // Write run_start event
      await eventWriter.write(runId, 'run_start', {
        totalNodes: 0, // Will be updated after DAG build
      });
      
      // Build DAG
      console.log('  📐 Building DAG...');
      const builder = new DagBuilder();
      
      // Simple DAG for now: builder -> verifier -> reviewer
      builder.spawnAgent({
        id: 'b1',
        role: 'builder',
        task: ticket.description,
        fileScope: ['src/'],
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
      builder.addEdge({ from: 'v1', to: 'r1' });

      const dag = builder.build();
      console.log(`    ✓ DAG built: ${dag.nodes.length} nodes`);

      // Update run_start with actual node count
      await eventWriter.write(runId, 'run_start', {
        totalNodes: dag.nodes.length,
      });

      // Validate DAG
      console.log('  ✓ Validating DAG...');
      const validator = new DagValidator();
      const validation = validator.validate(dag);
      
      if (!validation.valid) {
        console.error('    ✗ Validation failed:', validation.errors);
        await eventWriter.write(runId, 'run_done', {
          successfulNodes: 0,
          totalNodes: dag.nodes.length,
          error: 'DAG validation failed',
        });
        await eventWriter.close();
        return { runId, status: 'rejected' };
      }
      console.log('    ✓ DAG validated');

      // Execute DAG
      console.log('  ⚙️  Executing DAG...');
      const testDir = join(tmpdir(), `factory-${runId}`);
      await fs.mkdir(testDir, { recursive: true });
      const boardPath = join(testDir, 'board.jsonl');

      const roleRuntimes = new Map([
        ['builder', RuntimeFactory.createForRole('builder')],
        ['verifier', RuntimeFactory.createForRole('verifier')],
        ['reviewer', RuntimeFactory.createForRole('reviewer')],
      ]);

      const executor = new DagExecutor({
        repoPath: testDir,
        boardPath,
        roleRuntimes,
      });

      const result = await executor.execute(dag);
      
      // Write events from executor to persistence
      for (const event of result.events) {
        await eventWriter.write(
          runId,
          event.type as 'node_start' | 'node_complete' | 'node_failed',
          event.data,
          event.nodeId
        );
      }

      if (!result.success) {
        console.log('    ✗ Execution failed');
        await eventWriter.write(runId, 'run_done', {
          successfulNodes: Array.from(result.nodeExecutions.values()).filter(e => e.status === 'success').length,
          totalNodes: dag.nodes.length,
          error: 'Execution failed',
        });
        await eventWriter.close();
        
        // Cleanup
        await fs.rm(testDir, { recursive: true, force: true });
        
        return { runId, status: 'rejected' };
      }

      console.log('    ✓ DAG executed successfully');

      // Get reviewer verdict
      const reviewerExecution = result.nodeExecutions.get('r1');
      const reviewerOutput = reviewerExecution?.output ?? '';
      const verdict = reviewerOutput.toLowerCase().includes('approve') || 
                     reviewerOutput.toLowerCase().includes('lgtm') ? 'approve' : 'reject';

      console.log(`  📝 Reviewer verdict: ${verdict}`);

      // Post GitHub status (if we have a commit SHA)
      // For now, we'll skip this since we need actual repo integration
      // In production, this would extract the SHA from the ticket or repo

      // Write run_done event
      await eventWriter.write(runId, 'run_done', {
        successfulNodes: Array.from(result.nodeExecutions.values()).filter(e => e.status === 'success').length,
        totalNodes: dag.nodes.length,
      });

      // Cleanup
      await fs.rm(testDir, { recursive: true, force: true });

      console.log('  ✅ Ticket processed');

      return {
        runId,
        status: verdict === 'approve' ? 'pr_open' : 'rejected',
      };
    },
  });

  // Run one poll
  await worker.pollOnce();
  await eventWriter.close();

  console.log('\n✅ Factory run complete\n');
}

async function runSmoke(): Promise<void> {
  const hasLiveFlag = process.argv.includes('--live');
  
  if (!hasLiveFlag) {
    console.error('❌ Error: --live flag is required for smoke test');
    console.error('');
    console.error('This test makes real API calls and consumes credits.');
    console.error('Run with: factory smoke --live');
    console.error('');
    process.exit(1);
  }

  console.log('🔥 Factory Live Smoke Test\n');
  console.log('⚠️  This test will make real API calls and consume credits\n');

  const hfToken = process.env['HF_TOKEN'];
  if (!hfToken) {
    console.error('❌ Error: HF_TOKEN environment variable is required');
    process.exit(1);
  }

  // Test 1: HF router (builder model)
  console.log('Testing HF router (Qwen/Qwen4-35B-A3B)...');
  const builderStart = Date.now();
  
  try {
    const builderResponse = await fetch('https://router.huggingface.co/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${hfToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'Qwen/Qwen4-35B-A3B?provider=together',
        messages: [
          { role: 'user', content: 'Say "hello" and nothing else.' },
        ],
        max_tokens: 10,
      }),
    });

    if (!builderResponse.ok) {
      throw new Error(`HTTP ${builderResponse.status}: ${builderResponse.statusText}`);
    }

    type ChatCompletion = {
      choices: Array<{ message: { content: string } }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
      };
    };

    const builderData: ChatCompletion = await builderResponse.json() as ChatCompletion;
    const builderLatency = Date.now() - builderStart;
    
    const builderUsage = builderData.usage;
    const builderCachedTokens = builderUsage?.prompt_tokens_details?.cached_tokens ?? 0;
    
    console.log(`  ✓ Latency: ${builderLatency}ms`);
    console.log(`  ✓ Tokens: ${builderUsage?.total_tokens ?? 0} total (${builderCachedTokens} cached)`);
    console.log(`  ✓ Response: ${builderData.choices[0]?.message.content}`);
  } catch (error) {
    console.error(`  ✗ Failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }

  console.log('');

  // Test 2: DeepSeek (reviewer model)
  console.log('Testing DeepSeek reviewer (DeepSeek-V4.1-Flash-1017)...');
  const reviewerStart = Date.now();
  
  try {
    const reviewerResponse = await fetch('https://router.huggingface.co/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${hfToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-ai/DeepSeek-V4.1-Flash-1017?provider=together',
        messages: [
          { role: 'user', content: 'Say "LGTM" and nothing else.' },
        ],
        max_tokens: 10,
      }),
    });

    if (!reviewerResponse.ok) {
      throw new Error(`HTTP ${reviewerResponse.status}: ${reviewerResponse.statusText}`);
    }

    type ChatCompletion = {
      choices: Array<{ message: { content: string } }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
      };
    };

    const reviewerData: ChatCompletion = await reviewerResponse.json() as ChatCompletion;
    const reviewerLatency = Date.now() - reviewerStart;
    
    const reviewerUsage = reviewerData.usage;
    const reviewerCachedTokens = reviewerUsage?.prompt_tokens_details?.cached_tokens ?? 0;
    
    console.log(`  ✓ Latency: ${reviewerLatency}ms`);
    console.log(`  ✓ Tokens: ${reviewerUsage?.total_tokens ?? 0} total (${reviewerCachedTokens} cached)`);
    console.log(`  ✓ Response: ${reviewerData.choices[0]?.message.content}`);
  } catch (error) {
    console.error(`  ✗ Failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }

  console.log('');
  console.log('✅ Smoke test passed!\n');
}

async function main(): Promise<void> {
  const command = process.argv[2];
  const subcommand = process.argv[3];

  if (command === 'run' && subcommand === '--dry-run') {
    await runDryRun();
  } else if (command === 'run' && subcommand === '--production') {
    await runProduction();
  } else if (command === 'smoke') {
    await runSmoke();
  } else {
    console.log('Factory CLI\n');
    console.log('Usage:');
    console.log('  factory run --dry-run       Run end-to-end dry-run test');
    console.log('  factory run --production    Run production intake and execution');
    console.log('  factory smoke --live        Run live smoke test (requires HF_TOKEN)');
    console.log('');
    process.exit(0);
  }
}

main().catch((error) => {
  console.error('Error:', error);
  process.exit(1);
});
