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
  RealNotionClient,
  buildTicketDagFromTicket,
  createCloudStorageTranscriptStore,
  createFirestoreRunPersistence,
  createFirestoreTicketGuard,
  createTicketRoleRuntimes,
  defaultTicketDag,
  ensureGitHubPullRequest,
  resolveTicketRepo,
  runTicketDag,
  ticketBranchName,
} from '@factory/sdk';
import type {
  EventSink,
  NotionClient,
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
  createRoleRuntimes?: (
    ticketId: string,
    context?: { repo: string; branch: string; baseBranch: string },
  ) => Map<string, Runtime>;
  createNotionClient?: () => NotionClient | null;
  fetchFn?: typeof fetch;
}

function resolveNotionClient(factories: ProductionStorageFactories = {}): NotionClient | null {
  if (factories.createNotionClient) {
    return factories.createNotionClient();
  }
  const token = process.env['NOTION_TOKEN']?.trim();
  if (!token) return null;
  return new RealNotionClient(token);
}

async function readSummaryFromTranscripts(
  ticketId: string,
  transcriptStore?: TranscriptStore,
): Promise<string> {
  if (!transcriptStore) return '';
  for (const nodeId of ['reviewer', 'verifier', 'builder']) {
    const raw = await transcriptStore.getResult(ticketId, nodeId).catch(() => null);
    if (
      raw !== null &&
      typeof raw === 'object' &&
      'output' in raw &&
      typeof (raw as { output?: unknown }).output === 'string'
    ) {
      const text = (raw as { output: string }).output.trim();
      if (text.length > 0) {
        return text.slice(0, 4000);
      }
    }
  }
  return '';
}

function buildPrBody(ticketId: string, title: string, summary: string): string {
  const lines = [
    `Automated PR opened by \`factory-run-ticket\` for Notion ticket \`${ticketId}\`.`,
    '',
    `- **Ticket:** ${title}`,
    `- **Run ID:** \`${ticketId}\``,
  ];
  if (summary.length > 0) {
    lines.push('', '## Summary', '', summary);
  }
  return lines.join('\n');
}

export async function runTicket(
  ticketId: string,
  deps?: TicketDagDeps,
  factories: ProductionStorageFactories = {},
): Promise<TicketRunResult> {
  const resolved = deps ?? await productionDeps(ticketId, factories);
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
    return result;
  }

  if (!result.success) {
    console.log(JSON.stringify({
      ticketId: result.ticketId,
      started: true,
      success: false,
      ...(result.stoppedReason !== undefined ? { stoppedReason: result.stoppedReason } : {}),
    }));
    return result;
  }

  const githubToken = process.env['GITHUB_TOKEN']?.trim();
  if (githubToken && resolved.repo && resolved.branch) {
    const title = resolved.title?.trim() || `boty: ${ticketId}`;
    const summary = await readSummaryFromTranscripts(ticketId, resolved.transcriptStore);
    const pr = await ensureGitHubPullRequest({
      repo: resolved.repo,
      branch: resolved.branch,
      ...(resolved.baseBranch !== undefined ? { baseBranch: resolved.baseBranch } : {}),
      title,
      body: buildPrBody(ticketId, title, summary),
      token: githubToken,
      ...(factories.fetchFn !== undefined ? { fetchFn: factories.fetchFn } : {}),
    });

    if (pr.prUrl) {
      console.log(JSON.stringify({
        ticketId: result.ticketId,
        prUrl: pr.prUrl,
        prCreated: pr.created,
        prReused: pr.reused,
      }));
      const notionClient = resolveNotionClient(factories);
      if (notionClient) {
        await notionClient.updateTicket(ticketId, {
          status: 'PR open',
          pr: pr.prUrl,
          runId: ticketId,
        });
      }
      return { ...result, prUrl: pr.prUrl };
    }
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

  const notionClient = resolveNotionClient(factories);
  const ticket = notionClient ? await notionClient.getTicket(ticketId) : null;
  const repo = resolveTicketRepo(ticket?.repo);
  const branch = ticketBranchName(ticketId);
  const baseBranch = process.env['BOTY_BASE_BRANCH']?.trim() || 'main';

  const dag = ticket
    ? buildTicketDagFromTicket({ ...ticket, repo })
    : defaultTicketDag(ticketId);
  const validation = new DagValidator().validate(dag);
  if (!validation.valid) {
    const messages = validation.errors.map(error => error.message).join('; ');
    throw new Error(`Ticket DAG is invalid: ${messages}`);
  }
  const roleRuntimes = factories.createRoleRuntimes
    ? factories.createRoleRuntimes(ticketId, { repo, branch, baseBranch })
    : createTicketRoleRuntimes(ticketId, { repo, branch, baseBranch });
  return {
    guard: guardDeps.guard,
    nextCall: guardDeps.nextCall,
    dag,
    roleRuntimes,
    repoPath: process.env['REPO_PATH'] ?? '/workspace/repo',
    // Local JSONL remains as a debug mirror; Firestore is the durable board.
    boardPath: process.env['BOARD_PATH'] ?? '/tmp/factory-board.jsonl',
    ...(ticket?.title ? { title: ticket.title } : {}),
    repo,
    branch,
    baseBranch,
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
