import type { DagSpec, DagNode, DagEdge, NodeRole } from './dag-types.js';

export interface CoordinatorTool {
  name: string;
  handler: (args: Record<string, unknown>) => void;
}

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
