/**
 * Run-ticket entrypoint: admit one ticket, then execute its DAG.
 * Refuses the ticket when month-to-date HF spend plus the next call's
 * estimate would pass the monthly cap. The executor is built with hfSpend,
 * so a running DAG stops with run_done when a later call would pass the cap.
 */

import { DagValidator, RuntimeFactory, createFirestoreTicketGuard, defaultTicketDag, runTicketDag } from '@factory/sdk';
import type { Runtime, TicketDagDeps, TicketRunResult } from '@factory/sdk';

export async function runTicket(ticketId: string, deps?: TicketDagDeps): Promise<TicketRunResult> {
  const resolved = deps ?? await productionDeps(ticketId);
  const result = await runTicketDag(ticketId, resolved);
  if (!result.started) {
    console.log(JSON.stringify({
      ticketId: result.ticketId,
      started: false,
      reason: result.reason,
      monthToDateUsd: result.monthToDateUsd,
      estimateUsd: result.estimateUsd,
      capUsd: result.capUsd,
    }));
  } else if (result.stoppedReason === 'budget_exceeded') {
    console.log(JSON.stringify({
      ticketId: result.ticketId,
      started: true,
      stoppedReason: result.stoppedReason,
    }));
  }
  return result;
}

async function productionDeps(ticketId: string): Promise<TicketDagDeps> {
  const guardDeps = await createFirestoreTicketGuard();
  const dag = defaultTicketDag(ticketId);
  const validation = new DagValidator().validate(dag);
  if (!validation.valid) {
    const messages = validation.errors.map(error => error.message).join('; ');
    throw new Error(`Ticket DAG is invalid: ${messages}`);
  }
  const roleRuntimes = new Map<string, Runtime>([
    ['builder', RuntimeFactory.createForRole('builder')],
    ['verifier', RuntimeFactory.createForRole('verifier')],
    ['reviewer', RuntimeFactory.createForRole('reviewer')],
  ]);
  return {
    guard: guardDeps.guard,
    nextCall: guardDeps.nextCall,
    dag,
    roleRuntimes,
    repoPath: process.env['REPO_PATH'] ?? '/workspace/repo',
    boardPath: process.env['BOARD_PATH'] ?? '/tmp/factory-board.jsonl',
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
