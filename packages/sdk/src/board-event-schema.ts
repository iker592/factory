/**
 * Shared board event schema - written by W1 DAG executor, read by W3 dataset builder
 * 
 * This schema is the contract between TypeScript (W1) and Python (W3).
 * Keep synchronized with training/src/training/dataset.py
 */

export interface BoardEvent {
  timestamp: number;
  type: 'node_start' | 'node_complete' | 'node_failed' | 'dag_start' | 'dag_complete' | 'dag_failed';
  nodeId?: string;
  data?: {
    role?: string;
    task?: string;
    attempts?: number;
    output?: string;
    error?: string;
    totalNodes?: number;
    successfulNodes?: number;
  };
}

/**
 * Generate a sample board event for testing contract with W3
 */
export function generateSampleBoardEvents(): BoardEvent[] {
  return [
    {
      timestamp: Date.now(),
      type: 'dag_start',
      data: { totalNodes: 4 },
    },
    {
      timestamp: Date.now() + 100,
      type: 'node_start',
      nodeId: 'b1',
      data: { role: 'builder', task: 'Implement feature X' },
    },
    {
      timestamp: Date.now() + 200,
      type: 'node_complete',
      nodeId: 'b1',
      data: { attempts: 1, output: 'Implementation complete' },
    },
    {
      timestamp: Date.now() + 300,
      type: 'node_start',
      nodeId: 'b2',
      data: { role: 'builder', task: 'Implement feature Y' },
    },
    {
      timestamp: Date.now() + 400,
      type: 'node_complete',
      nodeId: 'b2',
      data: { attempts: 1, output: 'Implementation complete' },
    },
    {
      timestamp: Date.now() + 500,
      type: 'node_start',
      nodeId: 'v1',
      data: { role: 'verifier', task: 'Verify features' },
    },
    {
      timestamp: Date.now() + 600,
      type: 'node_complete',
      nodeId: 'v1',
      data: { attempts: 1, output: 'All checks passed' },
    },
    {
      timestamp: Date.now() + 700,
      type: 'node_start',
      nodeId: 'r1',
      data: { role: 'reviewer', task: 'Review implementation' },
    },
    {
      timestamp: Date.now() + 800,
      type: 'node_complete',
      nodeId: 'r1',
      data: { attempts: 1, output: 'LGTM' },
    },
    {
      timestamp: Date.now() + 900,
      type: 'dag_complete',
      data: { totalNodes: 4, successfulNodes: 4 },
    },
  ];
}
