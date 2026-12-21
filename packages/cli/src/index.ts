#!/usr/bin/env node

import { Command } from 'commander';
import { Runner, createModelFromEnv, RunLogger } from '@factory/sdk';
import { resolve } from 'path';

const program = new Command();

program
  .name('factory')
  .description('Coding agent harness')
  .version('0.1.0');

program
  .command('run')
  .description('Run a task against a repository')
  .requiredOption('--task <path>', 'Path to task markdown file')
  .requiredOption('--repo <path>', 'Path to target repository')
  .option('--max-attempts <number>', 'Maximum number of attempts', '3')
  .option('--log <path>', 'Path to run log', '.factory/runs.jsonl')
  .action(async (options: { task: string; repo: string; maxAttempts: string; log: string }) => {
    try {
      const model = createModelFromEnv();
      const runner = new Runner(model, options.log);
      
      const result = await runner.run({
        taskPath: resolve(options.task),
        repoPath: resolve(options.repo),
        maxAttempts: parseInt(options.maxAttempts, 10),
      });

      console.log(JSON.stringify(result, null, 2));
      process.exit(result.passed ? 0 : 1);
    } catch (error) {
      console.error('Error:', error instanceof Error ? error.message : String(error));
      process.exit(1);
    }
  });

program
  .command('stats')
  .description('Show statistics from run log')
  .option('--log <path>', 'Path to run log', '.factory/runs.jsonl')
  .action(async (options: { log: string }) => {
    try {
      const logger = new RunLogger(options.log);
      const stats = await logger.getStats();
      
      console.log('Run Statistics:');
      console.log(`Total runs: ${stats.totalRuns}`);
      console.log(`Pass rate: ${(stats.passRate * 100).toFixed(1)}%`);
      console.log(`Mean retries: ${stats.meanRetries.toFixed(2)}`);
    } catch (error) {
      console.error('Error:', error instanceof Error ? error.message : String(error));
      process.exit(1);
    }
  });

program.parse();
