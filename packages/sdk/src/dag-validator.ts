import type { DagSpec, DagValidationError, DagValidationResult } from './dag-types.js';

export class DagValidator {
  private readonly maxParallelismLimit: number;
  private readonly maxBudgetCap: number;

  constructor(maxParallelismLimit = 8, maxBudgetCap = 20) {
    this.maxParallelismLimit = maxParallelismLimit;
    this.maxBudgetCap = maxBudgetCap;
  }

  validate(dag: DagSpec): DagValidationResult {
    const errors: DagValidationError[] = [];

    errors.push(...this.validateNodes(dag));
    errors.push(...this.validateEdges(dag));
    errors.push(...this.validateCycles(dag));
    errors.push(...this.validateBuilderVerifierPairs(dag));
    errors.push(...this.validateReviewerTermination(dag));
    errors.push(...this.validateParallelism(dag));
    errors.push(...this.validateBudget(dag));
    errors.push(...this.validateFileScopes(dag));

    return {
      valid: errors.length === 0,
      errors,
    };
  }

  private validateNodes(dag: DagSpec): DagValidationError[] {
    const errors: DagValidationError[] = [];
    const ids = new Set<string>();

    for (const node of dag.nodes) {
      if (!node.id || node.id.trim() === '') {
        errors.push({
          code: 'INVALID_NODE_ID',
          message: 'Node ID cannot be empty',
          nodeId: node.id,
        });
      }

      if (ids.has(node.id)) {
        errors.push({
          code: 'DUPLICATE_NODE_ID',
          message: `Duplicate node ID: ${node.id}`,
          nodeId: node.id,
        });
      }
      ids.add(node.id);

      if (!['builder', 'verifier', 'reviewer'].includes(node.role)) {
        errors.push({
          code: 'INVALID_NODE_ROLE',
          message: `Invalid role for node ${node.id}: ${node.role}`,
          nodeId: node.id,
        });
      }

      if (!node.task || node.task.trim() === '') {
        errors.push({
          code: 'EMPTY_TASK',
          message: `Node ${node.id} has empty task`,
          nodeId: node.id,
        });
      }

      if (!Array.isArray(node.fileScope) || node.fileScope.length === 0) {
        errors.push({
          code: 'EMPTY_FILE_SCOPE',
          message: `Node ${node.id} has empty file scope`,
          nodeId: node.id,
        });
      }
    }

    return errors;
  }

  private validateEdges(dag: DagSpec): DagValidationError[] {
    const errors: DagValidationError[] = [];
    const nodeIds = new Set(dag.nodes.map(n => n.id));

    for (const edge of dag.edges) {
      if (!nodeIds.has(edge.from)) {
        errors.push({
          code: 'INVALID_EDGE_SOURCE',
          message: `Edge references non-existent source node: ${edge.from}`,
        });
      }

      if (!nodeIds.has(edge.to)) {
        errors.push({
          code: 'INVALID_EDGE_TARGET',
          message: `Edge references non-existent target node: ${edge.to}`,
        });
      }
    }

    return errors;
  }

  private validateCycles(dag: DagSpec): DagValidationError[] {
    const adjList = new Map<string, string[]>();
    for (const node of dag.nodes) {
      adjList.set(node.id, []);
    }
    for (const edge of dag.edges) {
      adjList.get(edge.from)?.push(edge.to);
    }

    const visited = new Set<string>();
    const recStack = new Set<string>();

    const hasCycle = (nodeId: string): boolean => {
      visited.add(nodeId);
      recStack.add(nodeId);

      const neighbors = adjList.get(nodeId) ?? [];
      for (const neighbor of neighbors) {
        if (!visited.has(neighbor)) {
          if (hasCycle(neighbor)) {
            return true;
          }
        } else if (recStack.has(neighbor)) {
          return true;
        }
      }

      recStack.delete(nodeId);
      return false;
    };

    for (const node of dag.nodes) {
      if (!visited.has(node.id)) {
        if (hasCycle(node.id)) {
          return [{
            code: 'CYCLE_DETECTED',
            message: 'DAG contains a cycle',
          }];
        }
      }
    }

    return [];
  }

  private validateBuilderVerifierPairs(dag: DagSpec): DagValidationError[] {
    const errors: DagValidationError[] = [];
    const nodeMap = new Map(dag.nodes.map(n => [n.id, n]));
    const outgoing = new Map<string, string[]>();

    for (const node of dag.nodes) {
      outgoing.set(node.id, []);
    }
    for (const edge of dag.edges) {
      outgoing.get(edge.from)?.push(edge.to);
    }

    for (const node of dag.nodes) {
      if (node.role === 'builder') {
        const descendants = this.getDescendants(node.id, outgoing);
        const hasVerifier = descendants.some(id => {
          const descendant = nodeMap.get(id);
          return descendant?.role === 'verifier';
        });

        if (!hasVerifier) {
          errors.push({
            code: 'BUILDER_WITHOUT_VERIFIER',
            message: `Builder node ${node.id} has no downstream verifier`,
            nodeId: node.id,
          });
        }
      }
    }

    return errors;
  }

  private validateReviewerTermination(dag: DagSpec): DagValidationError[] {
    const errors: DagValidationError[] = [];
    const nodeMap = new Map(dag.nodes.map(n => [n.id, n]));
    const outgoing = new Map<string, string[]>();

    for (const node of dag.nodes) {
      outgoing.set(node.id, []);
    }
    for (const edge of dag.edges) {
      outgoing.get(edge.from)?.push(edge.to);
    }

    const leaves = dag.nodes.filter(n => (outgoing.get(n.id)?.length ?? 0) === 0);
    
    if (leaves.length === 0 && dag.nodes.length > 0) {
      errors.push({
        code: 'NO_TERMINAL_NODES',
        message: 'DAG has no terminal nodes',
      });
      return errors;
    }

    for (const leaf of leaves) {
      if (leaf.role !== 'reviewer') {
        errors.push({
          code: 'NON_REVIEWER_TERMINAL',
          message: `Terminal node ${leaf.id} is not a reviewer`,
          nodeId: leaf.id,
        });
      }
    }

    for (const node of dag.nodes) {
      if (node.role !== 'reviewer') {
        const descendants = this.getDescendants(node.id, outgoing);
        const reachesReviewer = descendants.some(id => {
          const descendant = nodeMap.get(id);
          return descendant?.role === 'reviewer';
        });

        if (!reachesReviewer) {
          errors.push({
            code: 'PATH_WITHOUT_REVIEWER',
            message: `Node ${node.id} does not reach a reviewer`,
            nodeId: node.id,
          });
        }
      }
    }

    return errors;
  }

  private validateParallelism(dag: DagSpec): DagValidationError[] {
    const errors: DagValidationError[] = [];

    if (dag.maxParallelism > this.maxParallelismLimit) {
      errors.push({
        code: 'PARALLELISM_EXCEEDS_LIMIT',
        message: `Max parallelism ${dag.maxParallelism} exceeds limit ${this.maxParallelismLimit}`,
        details: { maxParallelism: dag.maxParallelism, limit: this.maxParallelismLimit },
      });
    }

    if (dag.maxParallelism < 1) {
      errors.push({
        code: 'INVALID_PARALLELISM',
        message: `Max parallelism must be at least 1, got ${dag.maxParallelism}`,
        details: { maxParallelism: dag.maxParallelism },
      });
    }

    return errors;
  }

  private validateBudget(dag: DagSpec): DagValidationError[] {
    const errors: DagValidationError[] = [];
    const totalAttempts = dag.nodes.reduce((sum, node) => sum + node.budget.maxAttempts, 0);

    if (dag.totalBudgetCap > this.maxBudgetCap) {
      errors.push({
        code: 'BUDGET_CAP_EXCEEDS_LIMIT',
        message: `Total budget cap ${dag.totalBudgetCap} exceeds limit ${this.maxBudgetCap}`,
        details: { cap: dag.totalBudgetCap, limit: this.maxBudgetCap },
      });
    }

    if (totalAttempts > dag.totalBudgetCap) {
      errors.push({
        code: 'BUDGET_EXCEEDS_CAP',
        message: `Sum of node attempts ${totalAttempts} exceeds budget cap ${dag.totalBudgetCap}`,
        details: { totalAttempts, cap: dag.totalBudgetCap },
      });
    }

    return errors;
  }

  private validateFileScopes(dag: DagSpec): DagValidationError[] {
    const errors: DagValidationError[] = [];
    const outgoing = this.buildOutgoingMap(dag);
    
    const builders = dag.nodes.filter(n => n.role === 'builder');
    
    for (let i = 0; i < builders.length; i++) {
      for (let j = i + 1; j < builders.length; j++) {
        const builder1 = builders[i];
        const builder2 = builders[j];
        
        if (!builder1 || !builder2) continue;
        
        const isSequential = this.hasPathForward(builder1.id, builder2.id, outgoing) ||
                             this.hasPathForward(builder2.id, builder1.id, outgoing);
        
        if (!isSequential) {
          const overlap = builder1.fileScope.filter(f => builder2.fileScope.includes(f));
          if (overlap.length > 0) {
            errors.push({
              code: 'OVERLAPPING_FILE_SCOPES',
              message: `Parallel builders ${builder1.id} and ${builder2.id} have overlapping file scopes`,
              details: { 
                node1: builder1.id, 
                node2: builder2.id, 
                overlap,
              },
            });
          }
        }
      }
    }

    return errors;
  }
  
  private buildOutgoingMap(dag: DagSpec): Map<string, string[]> {
    const outgoing = new Map<string, string[]>();
    for (const node of dag.nodes) {
      outgoing.set(node.id, []);
    }
    for (const edge of dag.edges) {
      outgoing.get(edge.from)?.push(edge.to);
    }
    return outgoing;
  }
  
  private hasPathForward(from: string, to: string, outgoing: Map<string, string[]>): boolean {
    const visited = new Set<string>();
    const queue = [from];

    while (queue.length > 0) {
      const current = queue.shift();
      if (current === undefined) break;
      
      if (current === to) return true;
      if (visited.has(current)) continue;
      
      visited.add(current);
      const children = outgoing.get(current) ?? [];
      queue.push(...children);
    }

    return false;
  }


  private getDescendants(nodeId: string, outgoing: Map<string, string[]>): string[] {
    const descendants = new Set<string>();
    const queue = [nodeId];

    while (queue.length > 0) {
      const current = queue.shift();
      if (current === undefined) break;

      const children = outgoing.get(current) ?? [];
      for (const child of children) {
        if (!descendants.has(child)) {
          descendants.add(child);
          queue.push(child);
        }
      }
    }

    return Array.from(descendants);
  }
}
