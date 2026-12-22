export type NodeRole = 'builder' | 'verifier' | 'reviewer';

export interface NodeBudget {
  maxAttempts: number;
  timeoutMs: number;
}

export interface DagNode {
  id: string;
  role: NodeRole;
  task: string;
  fileScope: string[];
  inputs: string[];
  budget: NodeBudget;
}

export interface DagEdge {
  from: string;
  to: string;
}

export interface DagSpec {
  nodes: DagNode[];
  edges: DagEdge[];
  maxParallelism: number;
  totalBudgetCap: number;
}

export interface DagValidationError {
  code: string;
  message: string;
  nodeId?: string;
  details?: Record<string, unknown>;
}

export interface DagValidationResult {
  valid: boolean;
  errors: DagValidationError[];
}

export type NodeStatus = 'pending' | 'running' | 'success' | 'failed' | 'skipped';

export interface NodeExecution {
  nodeId: string;
  status: NodeStatus;
  attempts: number;
  startTime?: number;
  endTime?: number;
  output?: string;
  error?: string;
}

export interface DagExecutionEvent {
  timestamp: number;
  type: 'node_start' | 'node_complete' | 'node_failed' | 'dag_start' | 'dag_complete' | 'dag_failed' | 'model_call' | 'run_done';
  nodeId?: string;
  data?: Record<string, unknown>;
}
