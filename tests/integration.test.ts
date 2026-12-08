import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Runner } from '../packages/sdk/src/runner.js';
import type { Model, ModelRequest, ModelResponse } from '../packages/sdk/src/index.js';
import { promises as fs } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomBytes } from 'crypto';

class FakeModel implements Model {
  private attemptCounts: Map<string, number> = new Map();

  getName(): string {
    return 'fake-model';
  }

  propose(request: ModelRequest): Promise<ModelResponse> {
    const taskMatch = request.task.match(/file: calculator\.ts\n\nImplement the `(\w+)` function/);
    const functionName = taskMatch?.[1];
    
    if (!functionName) {
      return Promise.reject(new Error('Could not parse function name from task'));
    }

    const currentAttempt = (this.attemptCounts.get(functionName) ?? 0) + 1;
    this.attemptCounts.set(functionName, currentAttempt);

    const implementations: Record<string, (attempt: number) => string> = {
      add: (attempt) => {
        if (attempt === 1) return 'return a + b;';
        return 'return a + b;';
      },
      subtract: (attempt) => {
        if (attempt === 1) return 'return a - b;';
        return 'return a - b;';
      },
      multiply: (attempt) => {
        if (attempt === 1) return 'return a * b;';
        return 'return a * b;';
      },
      divide: (attempt) => {
        if (attempt === 1) return 'return a + b;';
        return 'return a / b;';
      },
      modulo: (attempt) => {
        if (attempt === 1) return 'return a - b;';
        return 'return a % b;';
      },
      power: (attempt) => {
        if (attempt === 1) return 'return a * b;';
        return 'return Math.pow(a, b);';
      },
      max: (attempt) => {
        if (attempt === 1) return 'return Math.max(a, b);';
        return 'return Math.max(a, b);';
      },
      min: (attempt) => {
        if (attempt === 1) return 'return Math.min(a, b);';
        return 'return Math.min(a, b);';
      },
      abs: (attempt) => {
        if (attempt === 1) return 'return Math.abs(a);';
        return 'return Math.abs(a);';
      },
      negate: () => {
        return 'return a;';
      },
    };

    const impl = implementations[functionName];
    if (!impl) {
      return Promise.reject(new Error(`Unknown function: ${functionName}`));
    }

    const body = impl(currentAttempt);
    let updatedCode = request.currentCode;
    
    const regex = new RegExp(`(export function ${functionName}\\([^)]+\\)[^{]*{)([^}]+)}`);
    updatedCode = updatedCode.replace(regex, `$1\n  ${body}\n}`);

    return Promise.resolve({ code: updatedCode });
  }
}

describe('Factory Integration Tests', () => {
  let testDir: string;
  let targetRepoDir: string;
  let logPath: string;

  beforeEach(async () => {
    testDir = join(tmpdir(), `factory-test-${randomBytes(8).toString('hex')}`);
    await fs.mkdir(testDir, { recursive: true });
    
    targetRepoDir = join(testDir, 'target-repo');
    await fs.mkdir(targetRepoDir, { recursive: true });
    await fs.mkdir(join(targetRepoDir, 'tasks'), { recursive: true });

    await fs.copyFile(
      join(process.cwd(), 'fixtures/target-repo/factory.json'),
      join(targetRepoDir, 'factory.json')
    );
    await fs.copyFile(
      join(process.cwd(), 'fixtures/target-repo/package.json'),
      join(targetRepoDir, 'package.json')
    );
    await fs.copyFile(
      join(process.cwd(), 'fixtures/target-repo/calculator.ts'),
      join(targetRepoDir, 'calculator.ts')
    );
    await fs.copyFile(
      join(process.cwd(), 'fixtures/target-repo/test.js'),
      join(targetRepoDir, 'test.js')
    );

    for (let i = 1; i <= 10; i++) {
      const taskFiles = [
        'task1-add.md', 'task2-subtract.md', 'task3-multiply.md',
        'task4-divide.md', 'task5-modulo.md', 'task6-power.md',
        'task7-max.md', 'task8-min.md', 'task9-abs.md', 'task10-negate.md'
      ];
      await fs.copyFile(
        join(process.cwd(), 'fixtures/target-repo/tasks', taskFiles[i - 1] ?? ''),
        join(targetRepoDir, 'tasks', taskFiles[i - 1] ?? '')
      );
    }

    logPath = join(testDir, 'runs.jsonl');
  });

  afterEach(async () => {
    await fs.rm(testDir, { recursive: true, force: true });
  });

  it('should run all tasks with fake model and produce expected outcomes', async () => {
    const model = new FakeModel();
    const runner = new Runner(model, logPath);

    const taskFiles = [
      'task1-add.md', 'task2-subtract.md', 'task3-multiply.md',
      'task4-divide.md', 'task5-modulo.md', 'task6-power.md',
      'task7-max.md', 'task8-min.md', 'task9-abs.md', 'task10-negate.md'
    ];

    const results = [];
    for (const taskFile of taskFiles) {
      const result = await runner.run({
        taskPath: join(targetRepoDir, 'tasks', taskFile),
        repoPath: targetRepoDir,
        maxAttempts: 3,
      });
      results.push(result);
    }

    const passedTasks = results.filter(r => r.passed).length;
    const budgetExhausted = results.filter(r => !r.passed && r.attempts === 3).length;
    
    expect(passedTasks).toBe(9);
    expect(budgetExhausted).toBe(1);

    expect(results[0]?.attempts).toBe(1);
    expect(results[0]?.passed).toBe(true);
    
    expect(results[1]?.attempts).toBe(1);
    expect(results[1]?.passed).toBe(true);
    
    expect(results[2]?.attempts).toBe(1);
    expect(results[2]?.passed).toBe(true);
    
    expect(results[3]?.attempts).toBe(2);
    expect(results[3]?.passed).toBe(true);
    
    expect(results[4]?.attempts).toBe(2);
    expect(results[4]?.passed).toBe(true);
    
    expect(results[5]?.attempts).toBe(2);
    expect(results[5]?.passed).toBe(true);
    
    expect(results[6]?.attempts).toBe(1);
    expect(results[6]?.passed).toBe(true);
    
    expect(results[7]?.attempts).toBe(1);
    expect(results[7]?.passed).toBe(true);
    
    expect(results[8]?.attempts).toBe(1);
    expect(results[8]?.passed).toBe(true);
    
    expect(results[9]?.attempts).toBe(3);
    expect(results[9]?.passed).toBe(false);

    const logContent = await fs.readFile(logPath, 'utf-8');
    const logLines = logContent.trim().split('\n');
    expect(logLines).toHaveLength(10);

    for (const line of logLines) {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      expect(parsed).toHaveProperty('taskId');
      expect(parsed).toHaveProperty('model', 'fake-model');
      expect(parsed).toHaveProperty('attempts');
      expect(parsed).toHaveProperty('passed');
      expect(parsed).toHaveProperty('failureTypes');
      expect(parsed).toHaveProperty('durationMs');
    }

    const stats = await runner.getStats();
    expect(stats.totalRuns).toBe(10);
    expect(stats.passRate).toBeCloseTo(0.9, 1);
  }, 30000);
});
