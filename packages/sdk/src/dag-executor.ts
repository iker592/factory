import { randomBytes } from 'crypto';
import { promises as fs } from 'fs';
import { dirname } from 'path';
import type {
  DagSpec,
  DagNode,
  NodeExecution,
  DagExecutionEvent,
} from './dag-types.js';
import { RuntimeCallError, type Runtime, type RuntimeUsage } from './runtime.js';
import { HfSpendGuard, type SpendDecision } from './hf-spend.js';
import type { TokenCounts } from './hf-prices.js';
import type { BoardEvent, EventSink, TranscriptStore } from './storage.js';

export interface DagAgent {
  run(
    task: string,
    fileScope: string[],
    inputs: string[],
    signal?: AbortSignal,
  ): Promise<{
    success: boolean;
    output: string;
    usage?: {
      promptTokens: number;
      completionTokens: number;
      cachedTokens?: number;
      totalTokens: number;
    };
  }>;
}

export interface DagExecutorConfig {
  repoPath: string;
  boardPath: string;
  roleRuntimes: Map<string, Runtime>;
  /** When set, board events are also appended to this sink (Firestore in production). */
  eventSink?: EventSink;
  /** When set with runId, node results are uploaded (GCS in production). */
  transcriptStore?: TranscriptStore;
  /** Run id for EventSink / TranscriptStore. Defaults to hfSpend.runId when present. */
  runId?: string;
  /** When set, each model call is priced and the DAG stops at the monthly cap. */
  hfSpend?: {
    guard: HfSpendGuard;
    runId: string;
    /** Token estimate used before the call returns usage. Defaults to the pinned next-call size. */
    nextCall?: TokenCounts;
  };
}

export interface DagExecutionResult {
  success: boolean;
  nodeExecutions: Map<string, NodeExecution>;
  events: DagExecutionEvent[];
  stoppedReason?: 'budget_exceeded';
}

interface RunControl {
  failed: boolean;
  halted: boolean;
  denial: Extract<SpendDecision, { allowed: false }> | null;
  seq: number;
}

/**
 * How long DagExecutor waits for an aborted runtime to finish its own cleanup
 * (delete the K8s Job, read partial logs) before giving up on it.
 */
const ABORT_CLEANUP_GRACE_MS = 30_000;

export class DagExecutor {
  private config: DagExecutorConfig;

  constructor(config: DagExecutorConfig) {
    this.config = config;
  }

  private resolveRunId(): string | undefined {
    return this.config.runId ?? this.config.hfSpend?.runId;
  }

  async execute(dag: DagSpec): Promise<DagExecutionResult> {
    // Every execution gets its own attempt id: a repair attempt or a rerun in
    // the same month must reserve a FRESH pod cap instead of reusing a call id
    // that is already settled in the spend ledger.
    const attemptId = randomBytes(16).toString('hex');
    const nodeExecutions = new Map<string, NodeExecution>();
    const events: DagExecutionEvent[] = [];
    const control: RunControl = { failed: false, halted: false, denial: null, seq: 0 };

    for (const node of dag.nodes) {
      nodeExecutions.set(node.id, {
        nodeId: node.id,
        status: 'pending',
        attempts: 0,
      });
    }

    await this.postEvent(events, control, {
      timestamp: Date.now(),
      type: 'dag_start',
      data: { totalNodes: dag.nodes.length },
    });

    const incoming = this.buildIncomingMap(dag);
    const outgoing = this.buildOutgoingMap(dag);
    const inDegree = new Map<string, number>();

    for (const node of dag.nodes) {
      inDegree.set(node.id, incoming.get(node.id)?.length ?? 0);
    }

    const ready: string[] = [];
    for (const node of dag.nodes) {
      if ((inDegree.get(node.id) ?? 0) === 0) {
        ready.push(node.id);
      }
    }

    const running = new Map<string, Promise<void>>();

    while (ready.length > 0 || running.size > 0) {
      while (ready.length > 0 && running.size < dag.maxParallelism && !control.failed && !control.halted) {
        const nodeId = ready.shift();
        if (!nodeId) break;

        const node = dag.nodes.find(n => n.id === nodeId);
        if (!node) continue;

        const promise = this.executeNode(node, nodeExecutions, events, dag, control, attemptId)
          .then(() => {
            if (control.denial) {
              control.halted = true;
              return;
            }
            const execution = nodeExecutions.get(nodeId);
            if (execution?.status === 'failed') {
              control.failed = true;
              return;
            }

            const children = outgoing.get(nodeId) ?? [];
            for (const child of children) {
              const degree = inDegree.get(child) ?? 0;
              inDegree.set(child, degree - 1);
              
              if (degree - 1 === 0) {
                const parentsFailed = (incoming.get(child) ?? []).some(parentId => {
                  const parentExec = nodeExecutions.get(parentId);
                  return parentExec?.status === 'failed';
                });

                if (!parentsFailed && !control.failed && !control.halted) {
                  ready.push(child);
                } else {
                  const childExec = nodeExecutions.get(child);
                  if (childExec && childExec.status === 'pending') {
                    childExec.status = 'skipped';
                    nodeExecutions.set(child, childExec);
                  }
                }
              }
            }
          })
          .catch(() => {
            control.failed = true;
          })
          .finally(() => {
            running.delete(nodeId);
          });
        
        running.set(nodeId, promise);
      }

      if (running.size > 0) {
        await Promise.race(Array.from(running.values()));
      }

      if (control.failed || control.halted) {
        await Promise.all(Array.from(running.values()));
        
        for (const [nodeId, execution] of nodeExecutions) {
          if (execution.status === 'pending') {
            execution.status = 'skipped';
            nodeExecutions.set(nodeId, execution);
          }
        }
        
        break;
      }
    }

    if (control.denial && this.config.hfSpend) {
      const denial = control.denial;
      control.seq += 1;
      await this.config.hfSpend.guard.emitRunDone({
        runId: this.config.hfSpend.runId,
        seq: control.seq,
        monthToDateUsd: denial.monthToDateUsd,
        estimateUsd: denial.estimateUsd,
        capUsd: denial.capUsd,
      });
      await this.postEvent(events, control, {
        timestamp: Date.now(),
        type: 'run_done',
        data: {
          reason: 'budget_exceeded',
          monthToDateUsd: denial.monthToDateUsd,
          estimateUsd: denial.estimateUsd,
          capUsd: denial.capUsd,
        },
      });
      return {
        success: false,
        nodeExecutions,
        events,
        stoppedReason: 'budget_exceeded',
      };
    }

    const allSuccess = Array.from(nodeExecutions.values()).every(
      exec => exec.status === 'success' || exec.status === 'skipped'
    );

    await this.postEvent(events, control, {
      timestamp: Date.now(),
      type: allSuccess ? 'dag_complete' : 'dag_failed',
      data: { 
        totalNodes: dag.nodes.length,
        successfulNodes: Array.from(nodeExecutions.values()).filter(e => e.status === 'success').length,
      },
    });

    return {
      success: allSuccess,
      nodeExecutions,
      events,
    };
  }

  private async executeNode(
    node: DagNode,
    executions: Map<string, NodeExecution>,
    events: DagExecutionEvent[],
    _dag: DagSpec,
    control: RunControl,
    attemptId: string,
  ): Promise<void> {
    const execution = executions.get(node.id);
    if (!execution) return;

    const runtime = this.config.roleRuntimes.get(node.role);
    if (!runtime) {
      execution.status = 'failed';
      execution.error = `No runtime configured for role ${node.role}`;
      execution.endTime = Date.now();
      executions.set(node.id, execution);
      await this.postEvent(events, control, {
        timestamp: Date.now(),
        type: 'node_failed',
        nodeId: node.id,
        data: { error: execution.error },
      });
      return;
    }

    const spend = this.config.hfSpend;

    for (let attempt = 1; attempt <= node.budget.maxAttempts; attempt++) {
      const callId = spend
        ? `${spend.runId}:${node.id}:${attempt.toString()}:${attemptId}`
        : '';
      const agent = this.createAgent(runtime, node, callId);
      let reserved = false;
      if (spend) {
        const tokens = spend.nextCall ?? spend.guard.defaultTokens();
        const begun = await spend.guard.beginCall({
          callId,
          runId: spend.runId,
          model: runtime.getModel(),
          inputTokens: tokens.inputTokens,
          outputTokens: tokens.outputTokens,
          cachedInputTokens: tokens.cachedInputTokens,
        });
        if (!begun.allowed) {
          control.denial = begun;
          control.halted = true;
          execution.status = 'skipped';
          execution.endTime = Date.now();
          executions.set(node.id, execution);
          return;
        }
        reserved = true;
      }

      if (execution.status !== 'running') {
        execution.status = 'running';
        execution.startTime = Date.now();
        executions.set(node.id, execution);
        await this.postEvent(events, control, {
          timestamp: Date.now(),
          type: 'node_start',
          nodeId: node.id,
          data: { role: node.role, task: node.task },
        });
      }
      execution.attempts = attempt;
      
      const timer = this.timeout(node.budget.timeoutMs);
      try {
        const inputData = this.collectInputs(node, executions);
        const agentPromise = agent.run(node.task, node.fileScope, inputData, timer.signal);
        let result: Awaited<ReturnType<DagAgent['run']>>;
        try {
          result = await Promise.race([agentPromise, timer.promise]);
        } catch (raceError) {
          // The node budget expired: the signal is already aborted, so wait for
          // the runtime to finish its own cleanup (delete the K8s Job, read
          // partial logs) instead of leaving an orphan poll loop behind. A
          // runtime that reports real usage on abort wins over the bare timeout.
          const settled = await this.awaitAbortCleanup(agentPromise);
          if (settled instanceof RuntimeCallError && (settled.usage !== undefined || settled.usageUnknown)) {
            throw settled;
          }
          throw raceError;
        }

        if (spend) {
          const usage = result.usage;
          if (!usage) {
            throw new Error(`Model call ${callId} returned no usage`);
          }
          reserved = false;
          await this.settleCallUsage(
            spend,
            callId,
            node.id,
            runtime.getModel(),
            usage,
            events,
            control,
          );
        }

        if (result.success) {
          execution.status = 'success';
          execution.output = result.output;
          execution.endTime = Date.now();
          executions.set(node.id, execution);
          
          await this.postEvent(events, control, {
            timestamp: Date.now(),
            type: 'node_complete',
            nodeId: node.id,
            data: { attempts: attempt, output: result.output },
          });
          await this.putNodeResult(node.id, execution);
          return;
        }

        if (attempt === node.budget.maxAttempts) {
          execution.status = 'failed';
          execution.error = result.output;
          execution.endTime = Date.now();
          executions.set(node.id, execution);
          
          await this.postEvent(events, control, {
            timestamp: Date.now(),
            type: 'node_failed',
            nodeId: node.id,
            data: { attempts: attempt, error: result.output },
          });
          await this.putNodeResult(node.id, execution);
        }
      } catch (error) {
        if (spend && reserved) {
          reserved = false;
          try {
            if (error instanceof RuntimeCallError && error.usage !== undefined) {
              await this.settleCallUsage(
                spend,
                callId,
                node.id,
                runtime.getModel(),
                error.usage,
                events,
                control,
              );
            } else if (error instanceof RuntimeCallError && error.usageUnknown) {
              await spend.guard.markCallUsageUnknown(callId, error.usageUnknownReason);
            } else {
              await spend.guard.releaseCall(callId);
            }
          } catch (settlementError) {
            console.error(JSON.stringify({
              type: 'spend_settlement_failed',
              nodeId: node.id,
              callId,
              error: settlementError instanceof Error ? settlementError.message : String(settlementError),
            }));
          }
        }
        execution.status = 'failed';
        execution.error = error instanceof Error ? error.message : String(error);
        execution.endTime = Date.now();
        executions.set(node.id, execution);
        
        await this.postEvent(events, control, {
          timestamp: Date.now(),
          type: 'node_failed',
          nodeId: node.id,
          data: { attempts: attempt, error: execution.error },
        });
        await this.putNodeResult(node.id, execution);
        return;
      } finally {
        timer.clear();
      }
    }
  }

  private async settleCallUsage(
    spend: NonNullable<DagExecutorConfig['hfSpend']>,
    callId: string,
    nodeId: string,
    model: string,
    usage: RuntimeUsage,
    events: DagExecutionEvent[],
    control: RunControl,
  ): Promise<void> {
    control.seq += 1;
    const finished = await spend.guard.finishCall({
      callId,
      runId: spend.runId,
      seq: control.seq,
      nodeId,
      model,
      inputTokens: usage.promptTokens,
      outputTokens: usage.completionTokens,
      cachedInputTokens: usage.cachedTokens ?? 0,
      ...(usage.hfCostUsd !== undefined ? { hfCostUsd: usage.hfCostUsd } : {}),
      ...(usage.costUsd !== undefined ? { costUsd: usage.costUsd } : {}),
      ...(usage.costSource !== undefined ? { costSource: usage.costSource } : {}),
    });
    const cacheHitRate =
      usage.promptTokens === 0 ? 0 : (usage.cachedTokens ?? 0) / usage.promptTokens;
    await this.postEvent(events, control, {
      timestamp: Date.now(),
      type: 'model_call',
      nodeId,
      data: {
        nodeId,
        model,
        callId,
        inputTokens: usage.promptTokens,
        outputTokens: usage.completionTokens,
        cachedInputTokens: usage.cachedTokens ?? 0,
        usd: finished.costUsd,
        ...(usage.hfCostUsd !== undefined ? { hfCostUsd: usage.hfCostUsd } : {}),
        costSource: finished.event.data.costSource,
        cacheHitRate,
      },
    });
  }

  private createAgent(runtime: Runtime, _node: DagNode, callId: string): DagAgent {
    return {
      run: async (
        task: string,
        fileScope: string[],
        inputs: string[],
        signal?: AbortSignal,
      ): Promise<{
        success: boolean;
        output: string;
        usage: {
          promptTokens: number;
          completionTokens: number;
          cachedTokens?: number;
          totalTokens: number;
        };
      }> => {
        const userContent = [
          `Task: ${task}`,
          `Files in scope: ${fileScope.join(', ')}`,
          inputs.length > 0 ? `Input from dependencies:\n${inputs.join('\n')}` : '',
        ].filter(Boolean).join('\n\n');

        const request = {
          messages: [
            { role: 'user' as const, content: userContent },
          ],
          ...(callId.length > 0 ? { callId } : {}),
          ...(signal !== undefined ? { signal } : {}),
        };
        
        const response = await runtime.complete(request);
        
        // Check if response indicates failure (for testing compatibility)
        const success = response.content !== 'failure';
        
        return {
          success,
          output: response.content,
          usage: response.usage,
        };
      },
    };
  }

  private collectInputs(node: DagNode, executions: Map<string, NodeExecution>): string[] {
    return node.inputs
      .map(inputId => {
        const execution = executions.get(inputId);
        return execution?.output ?? '';
      })
      .filter(output => output.length > 0);
  }

  /**
   * Wait for an aborted agent call to finish its own cleanup (delete the K8s
   * Job, read partial logs, settle usage). Bounded so a runtime that ignores
   * the signal can never hang the DAG; returns the error it settled with, or
   * `undefined` when it resolved or did not settle in time.
   */
  private async awaitAbortCleanup(
    agentPromise: Promise<{ success: boolean; output: string }>,
  ): Promise<unknown> {
    let handle: ReturnType<typeof setTimeout> | undefined;
    const grace = new Promise<undefined>((resolve) => {
      // NOT unref'd: while we wait for the aborted runtime to clean up, this
      // timer may be the only handle keeping the event loop alive. It is
      // always cleared in the `finally` below.
      handle = setTimeout(() => resolve(undefined), ABORT_CLEANUP_GRACE_MS);
    });
    try {
      return await Promise.race([
        agentPromise.then(
          () => undefined,
          (err: unknown) => err,
        ),
        grace,
      ]);
    } finally {
      if (handle !== undefined) clearTimeout(handle);
    }
  }

  /**
   * Race helper that clears its timer when the agent settles, so a 300s
   * timeout does not keep the process alive after the node finishes.
   *
   * The timer is deliberately NOT unref'd: while a node is awaiting its
   * runtime, this timer may be the only handle keeping the event loop alive,
   * and unref'ing it lets the process exit mid-await (the early-exit
   * regression). `clear()` is called from the node's `finally`, so the timer
   * never outlives the node.
   *
   * The returned `signal` is aborted when the timeout fires, so a runtime that
   * owns remote work (a GKE Job) can stop polling, clean up and settle usage
   * instead of leaving an orphan poll loop holding the process open.
   */
  private timeout(ms: number): { promise: Promise<never>; clear: () => void; signal: AbortSignal } {
    let handle: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    const promise = new Promise<never>((_, reject) => {
      handle = setTimeout(
        () => {
          // Name the REAL node budget (ms) in the abort reason so a runtime
          // that owns remote work reports the node's own timeout, not its
          // default.
          const reason = new RuntimeCallError(`Timeout after ${ms}ms`, {
            usageUnknown: true,
            usageUnknownReason: 'node_timeout',
            budgetMs: ms,
          });
          controller.abort(reason);
          reject(reason);
        },
        ms,
      );
    });
    return {
      promise,
      signal: controller.signal,
      clear: (): void => {
        if (handle !== undefined) clearTimeout(handle);
        handle = undefined;
      },
    };
  }

  private async putNodeResult(nodeId: string, execution: NodeExecution): Promise<void> {
    const store = this.config.transcriptStore;
    const runId = this.resolveRunId();
    if (!store || !runId) return;
    await store.putResult(runId, nodeId, {
      status: execution.status,
      attempts: execution.attempts,
      output: execution.output,
      error: execution.error,
      startTime: execution.startTime,
      endTime: execution.endTime,
    });
  }

  private async postEvent(
    events: DagExecutionEvent[],
    control: RunControl,
    event: DagExecutionEvent,
  ): Promise<void> {
    events.push(event);

    if (event.type === 'node_failed') {
      console.error(JSON.stringify({
        type: 'node_failed',
        nodeId: event.nodeId,
        error: event.data?.['error'],
        attempts: event.data?.['attempts'],
      }));
    }
    
    await fs.mkdir(dirname(this.config.boardPath), { recursive: true });
    const line = JSON.stringify(event) + '\n';
    await fs.appendFile(this.config.boardPath, line, 'utf-8');

    // model_call / run_done are appended by HfSpendGuard when hfSpend is set.
    const spendOwned = this.config.hfSpend !== undefined
      && (event.type === 'model_call' || event.type === 'run_done');
    const sink = this.config.eventSink;
    const runId = this.resolveRunId();
    if (sink && runId && !spendOwned) {
      control.seq += 1;
      const boardEvent: BoardEvent = {
        runId,
        seq: control.seq,
        ts: new Date(event.timestamp).toISOString(),
        kind: event.type,
        ...(event.nodeId !== undefined ? { nodeId: event.nodeId } : {}),
        ...(event.data !== undefined ? { data: event.data } : {}),
      };
      await sink.append(boardEvent);
    }
  }

  private buildIncomingMap(dag: DagSpec): Map<string, string[]> {
    const incoming = new Map<string, string[]>();
    for (const node of dag.nodes) {
      incoming.set(node.id, []);
    }
    for (const edge of dag.edges) {
      incoming.get(edge.to)?.push(edge.from);
    }
    return incoming;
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
}
