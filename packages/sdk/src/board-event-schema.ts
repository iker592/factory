/**
 * Shared board event schema - written by W1 DAG executor, read by W3 dataset builder
 * 
 * This schema is the contract between TypeScript (W1) and Python (W3).
 * Keep synchronized with training/src/training/dataset.py
 * 
 * Updated for Milestone 2:
 * - Every event has runId and monotonic seq
 * - Explicit run-done event
 * - cachedTokens always populated on model-call events
 * - agent-message and per-check events
 */

export interface BoardEvent {
  timestamp: number;
  runId: string;
  seq: number;
  type: 'run_start' | 'run_done' | 'node_start' | 'node_complete' | 'node_failed' | 
        'dag_start' | 'dag_complete' | 'dag_failed' |
        'check_start' | 'check_complete' | 'check_failed' | 
        'agent_message' | 'model_call';
  nodeId?: string;
  data?: {
    role?: string;
    task?: string;
    attempts?: number;
    output?: string;
    error?: string;
    totalNodes?: number;
    successfulNodes?: number;
    checkName?: string;
    checkResult?: boolean;
    agentRole?: string;
    message?: string;
    model?: string;
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
    cachedTokens?: number;
  };
}

/**
 * Generate a sample board event for testing contract with W3
 */
export function generateSampleBoardEvents(): BoardEvent[] {
  const runId = 'run-test-123';
  let seq = 0;
  
  return [
    {
      timestamp: Date.now(),
      runId,
      seq: seq++,
      type: 'run_start',
      data: { totalNodes: 4 },
    },
    {
      timestamp: Date.now() + 100,
      runId,
      seq: seq++,
      type: 'node_start',
      nodeId: 'b1',
      data: { role: 'builder', task: 'Implement feature X' },
    },
    {
      timestamp: Date.now() + 150,
      runId,
      seq: seq++,
      type: 'model_call',
      nodeId: 'b1',
      data: { 
        model: 'Qwen/Qwen4-35B-A3B',
        promptTokens: 100,
        completionTokens: 50,
        totalTokens: 150,
        cachedTokens: 0,
      },
    },
    {
      timestamp: Date.now() + 200,
      runId,
      seq: seq++,
      type: 'node_complete',
      nodeId: 'b1',
      data: { attempts: 1, output: 'Implementation complete' },
    },
    {
      timestamp: Date.now() + 300,
      runId,
      seq: seq++,
      type: 'node_start',
      nodeId: 'b2',
      data: { role: 'builder', task: 'Implement feature Y' },
    },
    {
      timestamp: Date.now() + 350,
      runId,
      seq: seq++,
      type: 'model_call',
      nodeId: 'b2',
      data: { 
        model: 'Qwen/Qwen4-35B-A3B',
        promptTokens: 120,
        completionTokens: 60,
        totalTokens: 180,
        cachedTokens: 50,
      },
    },
    {
      timestamp: Date.now() + 400,
      runId,
      seq: seq++,
      type: 'node_complete',
      nodeId: 'b2',
      data: { attempts: 1, output: 'Implementation complete' },
    },
    {
      timestamp: Date.now() + 500,
      runId,
      seq: seq++,
      type: 'node_start',
      nodeId: 'v1',
      data: { role: 'verifier', task: 'Verify features' },
    },
    {
      timestamp: Date.now() + 550,
      runId,
      seq: seq++,
      type: 'check_start',
      nodeId: 'v1',
      data: { checkName: 'tests' },
    },
    {
      timestamp: Date.now() + 580,
      runId,
      seq: seq++,
      type: 'check_complete',
      nodeId: 'v1',
      data: { checkName: 'tests', checkResult: true },
    },
    {
      timestamp: Date.now() + 600,
      runId,
      seq: seq++,
      type: 'node_complete',
      nodeId: 'v1',
      data: { attempts: 1, output: 'All checks passed' },
    },
    {
      timestamp: Date.now() + 700,
      runId,
      seq: seq++,
      type: 'node_start',
      nodeId: 'r1',
      data: { role: 'reviewer', task: 'Review implementation' },
    },
    {
      timestamp: Date.now() + 750,
      runId,
      seq: seq++,
      type: 'model_call',
      nodeId: 'r1',
      data: { 
        model: 'deepseek-ai/DeepSeek-V4.1-Flash-1017',
        promptTokens: 200,
        completionTokens: 10,
        totalTokens: 210,
        cachedTokens: 150,
      },
    },
    {
      timestamp: Date.now() + 800,
      runId,
      seq: seq++,
      type: 'node_complete',
      nodeId: 'r1',
      data: { attempts: 1, output: 'LGTM' },
    },
    {
      timestamp: Date.now() + 900,
      runId,
      seq: seq++,
      type: 'run_done',
      data: { totalNodes: 4, successfulNodes: 4 },
    },
  ];
}
