/**
 * Coordinator with DAG building tools and automatic runtime fallback
 */

import type { Runtime, CompletionRequest, CompletionResponse, StreamEvent } from './runtime.js';
import { ClaudeUsageLimitError } from './claude-runtime.js';
import { RuntimeFactory } from './runtime-factory.js';
import type { DagSpec, DagNode, DagEdge, NodeRole } from './dag-types.js';

export interface CoordinatorRun {
  usedRuntime: 'primary' | 'fallback';
  response: CompletionResponse;
}

/**
 * DAG builder for creating execution graphs
 */
export class DagBuilder {
  private nodes: Map<string, DagNode> = new Map();
  private edges: DagEdge[] = [];
  private maxParallelism: number = 4;
  private totalBudgetCap: number = 10;

  spawnAgent(args: {
    id: string;
    role: NodeRole;
    task: string;
    fileScope: string[];
    inputs?: string[];
    maxAttempts?: number;
    timeoutMs?: number;
  }): void {
    if (this.nodes.has(args.id)) {
      throw new Error(`Node ${args.id} already exists`);
    }

    const node: DagNode = {
      id: args.id,
      role: args.role,
      task: args.task,
      fileScope: args.fileScope,
      inputs: args.inputs ?? [],
      budget: {
        maxAttempts: args.maxAttempts ?? 3,
        timeoutMs: args.timeoutMs ?? 300000,
      },
    };

    this.nodes.set(args.id, node);
  }

  addEdge(args: { from: string; to: string }): void {
    if (!this.nodes.has(args.from)) {
      throw new Error(`Source node ${args.from} does not exist`);
    }
    if (!this.nodes.has(args.to)) {
      throw new Error(`Target node ${args.to} does not exist`);
    }

    this.edges.push({ from: args.from, to: args.to });
  }

  setMaxParallelism(parallelism: number): void {
    if (parallelism < 1) {
      throw new Error('Max parallelism must be at least 1');
    }
    this.maxParallelism = parallelism;
  }

  setTotalBudgetCap(cap: number): void {
    if (cap < 1) {
      throw new Error('Total budget cap must be at least 1');
    }
    this.totalBudgetCap = cap;
  }

  build(): DagSpec {
    return {
      nodes: Array.from(this.nodes.values()),
      edges: this.edges,
      maxParallelism: this.maxParallelism,
      totalBudgetCap: this.totalBudgetCap,
    };
  }

  reset(): void {
    this.nodes.clear();
    this.edges = [];
    this.maxParallelism = 4;
    this.totalBudgetCap = 10;
  }
}

export interface CoordinatorTool {
  name: string;
  handler: (args: Record<string, unknown>) => void;
}

export function createCoordinatorTools(builder: DagBuilder): CoordinatorTool[] {
  return [
    {
      name: 'spawn_agent',
      handler: (args): void => {
        const spawnArgs: Parameters<typeof builder.spawnAgent>[0] = {
          id: String(args['id']),
          role: String(args['role']) as NodeRole,
          task: String(args['task']),
          fileScope: args['fileScope'] as string[],
        };
        
        if (args['inputs'] !== undefined) {
          spawnArgs.inputs = args['inputs'] as string[];
        }
        if (args['maxAttempts'] !== undefined) {
          spawnArgs.maxAttempts = args['maxAttempts'] as number;
        }
        if (args['timeoutMs'] !== undefined) {
          spawnArgs.timeoutMs = args['timeoutMs'] as number;
        }
        
        builder.spawnAgent(spawnArgs);
      },
    },
    {
      name: 'add_edge',
      handler: (args): void => {
        builder.addEdge({
          from: String(args['from']),
          to: String(args['to']),
        });
      },
    },
    {
      name: 'set_max_parallelism',
      handler: (args): void => {
        builder.setMaxParallelism(Number(args['parallelism']));
      },
    },
    {
      name: 'set_budget_cap',
      handler: (args): void => {
        builder.setTotalBudgetCap(Number(args['cap']));
      },
    },
  ];
}

/**
 * Coordinator that uses Claude Code/Opus 5.5 with automatic DeepSeek fallback
 * when the 5h usage window is exhausted
 */
export class Coordinator {
  private primary: Runtime;
  private fallback: Runtime;
  private currentRuntime: 'primary' | 'fallback' = 'primary';

  constructor(primary?: Runtime, fallback?: Runtime) {
    if (primary && fallback) {
      this.primary = primary;
      this.fallback = fallback;
    } else {
      const runtimes = RuntimeFactory.createCoordinatorWithFallback();
      this.primary = runtimes.primary;
      this.fallback = runtimes.fallback;
    }
  }

  /**
   * Execute a completion with automatic fallback on usage limit
   */
  async complete(request: CompletionRequest): Promise<CoordinatorRun> {
    // Try primary runtime first
    if (this.currentRuntime === 'primary') {
      try {
        const response = await this.primary.complete(request);
        return {
          usedRuntime: 'primary',
          response,
        };
      } catch (error) {
        if (error instanceof ClaudeUsageLimitError) {
          console.warn('Claude usage limit hit, switching to fallback coordinator');
          this.currentRuntime = 'fallback';
        } else {
          throw error;
        }
      }
    }

    // Use fallback runtime
    const response = await this.fallback.complete(request);
    return {
      usedRuntime: 'fallback',
      response,
    };
  }

  /**
   * Execute a streaming completion with automatic fallback
   */
  async streamComplete(
    request: CompletionRequest,
    onEvent: (event: StreamEvent) => void
  ): Promise<CoordinatorRun> {
    // Try primary runtime first
    if (this.currentRuntime === 'primary') {
      try {
        const response = await this.primary.streamComplete(request, onEvent);
        return {
          usedRuntime: 'primary',
          response,
        };
      } catch (error) {
        if (error instanceof ClaudeUsageLimitError) {
          console.warn('Claude usage limit hit, switching to fallback coordinator');
          this.currentRuntime = 'fallback';
          
          // Emit error event about the fallback
          onEvent({
            type: 'error',
            timestamp: Date.now(),
            data: {
              message: 'Switched to fallback coordinator due to usage limit',
              code: 'COORDINATOR_FALLBACK',
            },
          });
        } else {
          throw error;
        }
      }
    }

    // Use fallback runtime
    const response = await this.fallback.streamComplete(request, onEvent);
    return {
      usedRuntime: 'fallback',
      response,
    };
  }

  /**
   * Get the current active runtime name
   */
  getCurrentRuntime(): 'primary' | 'fallback' {
    return this.currentRuntime;
  }

  /**
   * Manually switch to fallback (for testing or manual override)
   */
  switchToFallback(): void {
    this.currentRuntime = 'fallback';
  }
}
