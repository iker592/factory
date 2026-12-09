export interface FactoryConfig {
  check: string;
}

export interface TaskConfig {
  taskPath: string;
  repoPath: string;
  maxAttempts: number;
}

export interface AttemptResult {
  success: boolean;
  output: string;
  error?: string;
}

export interface RunResult {
  taskId: string;
  model: string;
  attempts: number;
  passed: boolean;
  failureTypes: string[];
  durationMs: number;
}

export interface ModelRequest {
  task: string;
  currentCode: string;
  previousAttempts: Array<{
    proposedCode: string;
    checkOutput: string;
  }>;
}

export interface ModelResponse {
  code: string;
}
