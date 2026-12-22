/**
 * Ticket admission against the HF monthly cap, then a real DagExecutor.
 * Refuses before any DAG work when month-to-date plus the next call's
 * estimate would pass the cap. The executor receives the same guard as hfSpend,
 * so a running DAG stops with run_done when a later call would pass the cap.
 */

import { DagExecutor } from './dag-executor.js';
import type { DagSpec } from './dag-types.js';
import { HfSpendGuard, type PricedCall } from './hf-spend.js';
import { createFirestoreSpendLedger } from './spend-firestore.js';
import { HF_PRICES } from './hf-prices.js';
import { readHfMonthlyCapUsd } from './hf-spend.js';
import type { Runtime } from './runtime.js';
import { getModelConfig } from './config.js';
import { RuntimeFactory } from './runtime-factory.js';
import {
  GkeBotyRunner,
  GkeBotyRuntime,
  type GkeBotyRunnerConfig,
} from './gke-boty-runner.js';
import type { EventSink, TranscriptStore } from './storage.js';
import type { RunStore, RunSummaryDoc } from './storage-gcp.js';

export type BotyExecutionMode = 'local' | 'gke';

/**
 * Resolve execution mode from BOTY_EXECUTION_MODE.
 * Defaults to 'local' (in-process runtimes) so existing runs stay 100% backward-compatible.
 */
export function readBotyExecutionMode(
  env: NodeJS.ProcessEnv = process.env,
): BotyExecutionMode {
  return env['BOTY_EXECUTION_MODE']?.trim().toLowerCase() === 'gke' ? 'gke' : 'local';
}

export interface CreateTicketRoleRuntimesOptions {
  executionMode?: BotyExecutionMode;
  gkeConfig?: GkeBotyRunnerConfig;
  gkeRunner?: GkeBotyRunner;
}

/**
 * Build role runtimes for a ticket DAG.
 * - 'local' (default): in-process RuntimeFactory runtimes
 * - 'gke': isolated GKE Autopilot `boty-kernel run` Job pods via GkeBotyRunner
 */
export function createTicketRoleRuntimes(
  ticketId: string,
  options: CreateTicketRoleRuntimesOptions = {},
): Map<string, Runtime> {
  const mode = options.executionMode ?? readBotyExecutionMode();
  const roles = ['builder', 'verifier', 'reviewer'] as const;

  if (mode === 'gke') {
    const runner = options.gkeRunner ?? new GkeBotyRunner(options.gkeConfig);
    return new Map<string, Runtime>(
      roles.map(role => {
        const modelCfg = getModelConfig(role);
        return [
          role,
          new GkeBotyRuntime({
            runner,
            ticketId,
            role,
            model: modelCfg.model,
            baseUrl: modelCfg.baseUrl,
          }),
        ];
      }),
    );
  }

  return new Map<string, Runtime>(
    roles.map(role => [role, RuntimeFactory.createForRole(role)]),
  );
}

export interface TicketRunDeps {
  guard: HfSpendGuard;
  nextCall: PricedCall;
  start: (ticketId: string) => Promise<void>;
}

export interface TicketDagDeps {
  guard: HfSpendGuard;
  nextCall: PricedCall;
  dag: DagSpec;
  roleRuntimes: Map<string, Runtime>;
  repoPath: string;
  boardPath: string;
  /** When set, board events are dual-written (Firestore in production). */
  eventSink?: EventSink;
  /** When set, node results are uploaded (GCS in production). */
  transcriptStore?: TranscriptStore;
  /** When set, runs/{runId} is upserted at start and finish. */
  runStore?: RunStore;
}

export type TicketRunResult =
  | { started: true; ticketId: string; success: true }
  | {
      started: true;
      ticketId: string;
      success: false;
      stoppedReason?: 'budget_exceeded' | 'dag_failed';
    }
  | {
      started: false;
      ticketId: string;
      reason: 'budget_exceeded';
      monthToDateUsd: number;
      estimateUsd: number;
      capUsd: number;
    };

export async function runGuardedTicket(ticketId: string, deps: TicketRunDeps): Promise<TicketRunResult> {
  const decision = await deps.guard.admit(ticketId, deps.nextCall);
  if (!decision.allowed) {
    return {
      started: false,
      ticketId,
      reason: 'budget_exceeded',
      monthToDateUsd: decision.monthToDateUsd,
      estimateUsd: decision.estimateUsd,
      capUsd: decision.capUsd,
    };
  }
  await deps.start(ticketId);
  return { started: true, ticketId, success: true };
}

/**
 * Admit the ticket, then execute its DAG on a DagExecutor that carries hfSpend.
 * success is false when the DAG fails or stops for budget_exceeded.
 */
export async function runTicketDag(ticketId: string, deps: TicketDagDeps): Promise<TicketRunResult> {
  const decision = await deps.guard.admit(ticketId, deps.nextCall);
  if (!decision.allowed) {
    return {
      started: false,
      ticketId,
      reason: decision.reason,
      monthToDateUsd: decision.monthToDateUsd,
      estimateUsd: decision.estimateUsd,
      capUsd: decision.capUsd,
    };
  }

  const repo = resolveRunRepo(deps.repoPath);
  if (deps.runStore) {
    const summary: RunSummaryDoc = {
      title: ticketId,
      repo,
      status: 'running',
      createdAt: new Date().toISOString(),
      ticketId,
    };
    await deps.runStore.upsertRun(ticketId, summary);
  }

  try {
    const execution = await new DagExecutor({
      repoPath: deps.repoPath,
      boardPath: deps.boardPath,
      roleRuntimes: deps.roleRuntimes,
      runId: ticketId,
      ...(deps.eventSink !== undefined ? { eventSink: deps.eventSink } : {}),
      ...(deps.transcriptStore !== undefined ? { transcriptStore: deps.transcriptStore } : {}),
      hfSpend: {
        guard: deps.guard,
        runId: ticketId,
        nextCall: {
          inputTokens: deps.nextCall.inputTokens,
          outputTokens: deps.nextCall.outputTokens,
          cachedInputTokens: deps.nextCall.cachedInputTokens,
        },
      },
    }).execute(deps.dag);

    if (execution.stoppedReason === 'budget_exceeded') {
      await finalizeRun(deps.runStore, ticketId, 'failed');
      return { started: true, ticketId, success: false, stoppedReason: 'budget_exceeded' };
    }

    if (!execution.success) {
      await finalizeRun(deps.runStore, ticketId, 'failed');
      return { started: true, ticketId, success: false, stoppedReason: 'dag_failed' };
    }

    await finalizeRun(deps.runStore, ticketId, 'passed');
    return { started: true, ticketId, success: true };
  } finally {
    await deps.guard.releaseCall(`admit:${ticketId}`);
  }
}

/**
 * Prefer REPO_URL (git remote), then the ticket's workspace path.
 * Never write a placeholder like "unknown".
 */
export function resolveRunRepo(repoPath: string): string {
  const url = process.env['REPO_URL']?.trim();
  if (url) return url;
  const trimmed = repoPath.trim();
  if (trimmed.length > 0) return trimmed;
  const pathEnv = process.env['REPO_PATH']?.trim();
  if (pathEnv) return pathEnv;
  return repoPath;
}

/** Finish patch only — must not rewrite createdAt or wipe repo. */
async function finalizeRun(
  runStore: RunStore | undefined,
  ticketId: string,
  status: 'passed' | 'failed',
): Promise<void> {
  if (!runStore) return;
  await runStore.upsertRun(ticketId, {
    status,
    finishedAt: new Date().toISOString(),
  });
}

/** Builder, then verifier, then reviewer. Production uses this until a coordinator supplies a plan. */
export function defaultTicketDag(ticketId: string): DagSpec {
  const task = `Work ticket ${ticketId}`;
  const budget = { maxAttempts: 1, timeoutMs: 300_000 };
  return {
    nodes: [
      {
        id: 'builder',
        role: 'builder',
        task,
        fileScope: [`src/${ticketId}.ts`],
        inputs: [],
        budget,
      },
      {
        id: 'verifier',
        role: 'verifier',
        task,
        fileScope: [`tests/${ticketId}.test.ts`],
        inputs: ['builder'],
        budget,
      },
      {
        id: 'reviewer',
        role: 'reviewer',
        task,
        fileScope: [`src/${ticketId}.ts`],
        inputs: ['verifier'],
        budget,
      },
    ],
    edges: [
      { from: 'builder', to: 'verifier' },
      { from: 'verifier', to: 'reviewer' },
    ],
    maxParallelism: 1,
    totalBudgetCap: 3,
  };
}

export async function createFirestoreTicketGuard(
  events?: EventSink,
): Promise<{ guard: HfSpendGuard; nextCall: PricedCall }> {
  const ledger = await createFirestoreSpendLedger();
  const guard = new HfSpendGuard(ledger, {
    capUsd: readHfMonthlyCapUsd(),
    ...(events !== undefined ? { events } : {}),
  });
  const model = process.env['HF_NEXT_MODEL'] ?? 'Qwen/Qwen4-35B-A3B';
  const tokens = HF_PRICES.defaultNextCall;
  return {
    guard,
    nextCall: {
      model,
      inputTokens: tokens.inputTokens,
      outputTokens: tokens.outputTokens,
      cachedInputTokens: tokens.cachedInputTokens,
    },
  };
}
