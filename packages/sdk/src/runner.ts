import { promises as fs } from 'fs';
import { join } from 'path';
import { exec } from 'child_process';
import { promisify } from 'util';
import type { TaskConfig, FactoryConfig, AttemptResult, RunResult, ModelRequest } from './types.js';
import type { Model } from './model.js';
import { RunLogger } from './logger.js';

const execAsync = promisify(exec);

export class Runner {
  private model: Model;
  private logger: RunLogger;

  constructor(model: Model, logPath: string) {
    this.model = model;
    this.logger = new RunLogger(logPath);
  }

  async run(config: TaskConfig): Promise<RunResult> {
    const startTime = Date.now();
    const task = await fs.readFile(config.taskPath, 'utf-8');
    const factoryConfig = await this.loadFactoryConfig(config.repoPath);
    const targetFile = this.findTargetFile(config.repoPath, task);
    const currentCode = await fs.readFile(targetFile, 'utf-8');
    
    const taskId = config.taskPath.split('/').pop()?.replace('.md', '') ?? 'unknown';
    const failureTypes: string[] = [];
    const previousAttempts: Array<{ proposedCode: string; checkOutput: string }> = [];

    for (let attempt = 1; attempt <= config.maxAttempts; attempt++) {
      const request: ModelRequest = {
        task,
        currentCode: attempt === 1 ? currentCode : previousAttempts[previousAttempts.length - 1]?.proposedCode ?? currentCode,
        previousAttempts,
      };

      const response = await this.model.propose(request);
      const cleanedCode = this.extractCode(response.code);
      await fs.writeFile(targetFile, cleanedCode, 'utf-8');

      const checkResult = await this.runCheck(config.repoPath, factoryConfig.check);
      
      if (checkResult.success) {
        const result: RunResult = {
          taskId,
          model: this.model.getName(),
          attempts: attempt,
          passed: true,
          failureTypes,
          durationMs: Date.now() - startTime,
        };
        await this.logger.log(result);
        return result;
      }

      const failureType = this.classifyFailure(checkResult.output);
      failureTypes.push(failureType);
      previousAttempts.push({
        proposedCode: cleanedCode,
        checkOutput: checkResult.output,
      });
    }

    const result: RunResult = {
      taskId,
      model: this.model.getName(),
      attempts: config.maxAttempts,
      passed: false,
      failureTypes,
      durationMs: Date.now() - startTime,
    };
    await this.logger.log(result);
    return result;
  }

  async getStats(): Promise<{ totalRuns: number; passRate: number; meanRetries: number }> {
    return this.logger.getStats();
  }

  private async loadFactoryConfig(repoPath: string): Promise<FactoryConfig> {
    const configPath = join(repoPath, 'factory.json');
    const content = await fs.readFile(configPath, 'utf-8');
    return JSON.parse(content) as FactoryConfig;
  }

  private findTargetFile(repoPath: string, task: string): string {
    const match = task.match(/file:\s*([^\s]+)/);
    if (!match?.[1]) {
      throw new Error('Task must specify target file with "file: <path>"');
    }
    return join(repoPath, match[1]);
  }

  private async runCheck(repoPath: string, checkCommand: string): Promise<AttemptResult> {
    try {
      const { stdout, stderr } = await execAsync(checkCommand, {
        cwd: repoPath,
        env: { ...process.env, NODE_ENV: 'test' },
      });
      return {
        success: true,
        output: stdout + stderr,
      };
    } catch (error) {
      const err = error as { stdout: string; stderr: string; message: string };
      return {
        success: false,
        output: err.stdout + err.stderr,
        error: err.message,
      };
    }
  }

  private extractCode(response: string): string {
    const match = response.match(/```(?:typescript|ts|javascript|js)?\n([\s\S]*?)```/);
    if (match?.[1]) {
      return match[1].trim();
    }
    return response.trim();
  }

  private classifyFailure(output: string): string {
    if (output.includes('type error') || output.includes('Type')) {
      return 'type';
    }
    if (output.includes('test') || output.includes('expected')) {
      return 'test';
    }
    if (output.includes('lint') || output.includes('error')) {
      return 'lint';
    }
    return 'unknown';
  }
}
