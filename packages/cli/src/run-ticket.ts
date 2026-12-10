/**
 * Run-ticket entrypoint: coordinator, validator and executor for one ticket.
 * Started by intake for each claimed ticket.
 * Refuses the ticket when month-to-date HF spend plus the next call's
 * estimate would pass the monthly cap.
 */

import { createFirestoreTicketGuard, runGuardedTicket } from '@factory/sdk';
import type { TicketRunDeps, TicketRunResult } from '@factory/sdk';

export async function runTicket(ticketId: string, deps?: TicketRunDeps): Promise<TicketRunResult> {
  const resolved = deps ?? await defaultDeps();
  const result = await runGuardedTicket(ticketId, resolved);
  if (!result.started) {
    console.log(JSON.stringify({
      ticketId: result.ticketId,
      started: false,
      reason: result.reason,
      monthToDateUsd: result.monthToDateUsd,
      estimateUsd: result.estimateUsd,
      capUsd: result.capUsd,
    }));
  }
  return result;
}

async function defaultDeps(): Promise<TicketRunDeps> {
  const guardDeps = await createFirestoreTicketGuard();
  return {
    guard: guardDeps.guard,
    nextCall: guardDeps.nextCall,
    start: async (id: string): Promise<void> => {
      console.log(`Admitted ticket ${id}`);
      // Coordinator, validator and DagExecutor (with hfSpend) attach here.
      await Promise.resolve();
    },
  };
}

// CLI entry point
if (import.meta.url === `file://${process.argv[1]}`) {
  const ticketId = process.argv[2];
  if (!ticketId) {
    console.error('Usage: run-ticket <ticketId>');
    process.exit(1);
  }
  
  runTicket(ticketId).catch(err => {
    console.error('Run ticket failed:', err);
    process.exit(1);
  });
}
