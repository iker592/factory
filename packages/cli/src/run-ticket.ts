/**
 * Run-ticket entrypoint: admit one ticket, then execute its DAG.
 * Refuses the ticket when month-to-date HF spend plus the next call's
 * estimate would pass the monthly cap. The executor is built with hfSpend,
 * so a running DAG stops with run_done when a later call would pass the cap.
 *
 * Production deps persist runs/{runId} + events to Firestore and upload
 * node results to gs://iker-factory-transcripts (or GCS_BUCKET).
 */

import {
  DagValidator,
  RuntimeFactory,
  createCloudStorageTranscriptStore,
  createFirestoreRunPersistence,
  createFirestoreTicketGuard,
  defaultTicketDag,
  runTicketDag,
} from '@factory/sdk';
import type {
  EventSink,
  Runtime,
  RunStore,
  TicketDagDeps,
  TicketRunResult,
  TranscriptStore,
} from '@factory/sdk';

export interface ProductionStorageFactories {
  createRunPersistence?: () => Promise<{ eventSink: EventSink; runStore: RunStore }>;
  createTranscriptStore?: () => Promise<TranscriptStore>;
  createGuard?: (events?: EventSink) => Promise<{
    guard: TicketDagDeps['guard'];
    nextCall: TicketDagDeps['nextCall'];
  }>;
}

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
  } else if (!result.success) {
    console.log(JSON.stringify({
      ticketId: result.ticketId,
      started: true,
      success: false,
      ...(result.stoppedReason !== undefined ? { stoppedReason: result.stoppedReason } : {}),
    }));
  }
  return result;
}

/**
 * Build production TicketDagDeps: Firestore runs + events, GCS transcripts.
 * Factories are injectable for unit tests (no live GCP).
 */
export async function productionDeps(
  ticketId: string,
  factories: ProductionStorageFactories = {},
): Promise<TicketDagDeps> {
  const createPersistence = factories.createRunPersistence ?? createFirestoreRunPersistence;
  const createTranscripts = factories.createTranscriptStore ?? createCloudStorageTranscriptStore;
  const createGuard = factories.createGuard ?? createFirestoreTicketGuard;

  const { eventSink, runStore } = await createPersistence();
  const transcriptStore = await createTranscripts();
  const guardDeps = await createGuard(eventSink);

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
    // Local JSONL remains as a debug mirror; Firestore is the durable board.
    boardPath: process.env['BOARD_PATH'] ?? '/tmp/factory-board.jsonl',
    eventSink,
    transcriptStore,
    runStore,
  };
}

/** True when the CLI should exit non-zero for this ticket result. */
export function shouldExitNonZero(result: TicketRunResult): boolean {
  return !result.started || result.success === false;
}

// CLI entry point
if (import.meta.url === `file://${process.argv[1]}`) {
  const ticketId = process.argv[2];
  if (!ticketId) {
    console.error('Usage: run-ticket <ticketId>');
    process.exit(1);
  }

  runTicket(ticketId)
    .then(result => {
      if (shouldExitNonZero(result)) {
        process.exitCode = 1;
      }
    })
    .catch(err => {
      console.error('Run ticket failed:', err);
      process.exit(1);
    });
}
