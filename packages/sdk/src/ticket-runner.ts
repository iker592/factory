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
}

export type TicketRunResult =
  | { started: true; ticketId: string; stoppedReason?: 'budget_exceeded' }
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
  return { started: true, ticketId };
}

/**
 * Admit the ticket, then execute its DAG on a DagExecutor that carries hfSpend.
 * stoppedReason is budget_exceeded when the executor appends run_done.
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

  try {
    const execution = await new DagExecutor({
      repoPath: deps.repoPath,
      boardPath: deps.boardPath,
      roleRuntimes: deps.roleRuntimes,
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
      return { started: true, ticketId, stoppedReason: 'budget_exceeded' };
    }
    return { started: true, ticketId };
  } finally {
    await deps.guard.releaseCall(`admit:${ticketId}`);
  }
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

export async function createFirestoreTicketGuard(): Promise<{ guard: HfSpendGuard; nextCall: PricedCall }> {
  const ledger = await createFirestoreSpendLedger();
  const guard = new HfSpendGuard(ledger, { capUsd: readHfMonthlyCapUsd() });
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
