import { promises as fs } from 'fs';
import { dirname } from 'path';
import type { RunResult } from './types.js';

export class RunLogger {
  private logPath: string;

  constructor(logPath: string) {
    this.logPath = logPath;
  }

  async log(result: RunResult): Promise<void> {
    await fs.mkdir(dirname(this.logPath), { recursive: true });
    const line = JSON.stringify(result) + '\n';
    await fs.appendFile(this.logPath, line, 'utf-8');
  }

  async getStats(): Promise<{ totalRuns: number; passRate: number; meanRetries: number }> {
    try {
      const content = await fs.readFile(this.logPath, 'utf-8');
      const lines = content.trim().split('\n').filter(l => l.length > 0);
      
      if (lines.length === 0) {
        return { totalRuns: 0, passRate: 0, meanRetries: 0 };
      }

      const results = lines.map(line => JSON.parse(line) as RunResult);
      const passed = results.filter(r => r.passed).length;
      const totalRetries = results.reduce((sum, r) => sum + (r.attempts - 1), 0);

      return {
        totalRuns: results.length,
        passRate: passed / results.length,
        meanRetries: totalRetries / results.length,
      };
    } catch {
      return { totalRuns: 0, passRate: 0, meanRetries: 0 };
    }
  }
}
