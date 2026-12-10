/**
 * Ticket admission against the HF monthly cap.
 * Refuses before any DAG work when month-to-date plus the next call's
 * estimate would pass the cap. The running-DAG stop lives on DagExecutor.
 */

import { HfSpendGuard, type PricedCall } from './hf-spend.js';
import { createFirestoreSpendLedger } from './spend-firestore.js';
import { HF_PRICES } from './hf-prices.js';
import { readHfMonthlyCapUsd } from './hf-spend.js';

export interface TicketRunDeps {
  guard: HfSpendGuard;
  nextCall: PricedCall;
  start: (ticketId: string) => Promise<void>;
}

export type TicketRunResult =
  | { started: true; ticketId: string }
  | {
      started: false;
      ticketId: string;
      reason: 'budget_exceeded';
      monthToDateUsd: number;
      estimateUsd: number;
      capUsd: number;
    };

export async function runGuardedTicket(ticketId: string, deps: TicketRunDeps): Promise<TicketRunResult> {
  const decision = await deps.guard.decide(deps.nextCall);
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
