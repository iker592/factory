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
  resolvePullRequestHeadSha,
  resolveTicketRepo,
  runTicketDag,
  ticketBranchName,
  waitForCiChecks,
} from '@factory/sdk';
import type {
  EventSink,
  LocalVerifyResult,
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
  /** Injectable local CI verifier (real CI commands judged by exit codes). */
  createVerifyLocal?: () => (() => Promise<LocalVerifyResult>) | undefined;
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
  const resolved = deps ?? (await productionDeps(ticketId, factories));
  const githubToken = process.env['GITHUB_TOKEN']?.trim();
  const hasGitHub = Boolean(githubToken && resolved.repo && resolved.branch);

  // When a GitHub PR flow is available, the CI gate runs AFTER the DAG but
  // BEFORE the run is finalized `passed`, so a run is never recorded as passed
  // before PR + GitHub CI checks pass.
  let prInfo:
    | { prUrl?: string; prNumber?: number; headSha?: string }
    | undefined;
  if (hasGitHub) {
    const title = resolved.title?.trim() || `boty: ${ticketId}`;
    const summary = await readSummaryFromTranscripts(ticketId, resolved.transcriptStore);
    const pr = await ensureGitHubPullRequest({
      repo: resolved.repo as string,
      branch: resolved.branch as string,
      ...(resolved.baseBranch !== undefined ? { baseBranch: resolved.baseBranch } : {}),
      title,
      body: buildPrBody(ticketId, title, summary),
      token: githubToken as string,
      ...(factories.fetchFn !== undefined ? { fetchFn: factories.fetchFn } : {}),
    });

    if (pr.prUrl) {
      console.log(JSON.stringify({
        ticketId,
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
    }

    prInfo = {
      ...(pr.prUrl !== undefined ? { prUrl: pr.prUrl } : {}),
      ...(pr.prNumber !== undefined ? { prNumber: pr.prNumber } : {}),
      ...(pr.headSha !== undefined ? { headSha: pr.headSha } : {}),
    };
  }

  // Local verification is explicit: injected via factories or provided in deps.
  // It never runs implicitly against an arbitrary repoPath.
  const verifyLocal = resolved.verifyLocal ?? factories.createVerifyLocal?.();
  const dagDeps: TicketDagDeps =
    verifyLocal === undefined ? resolved : { ...resolved, verifyLocal };
  const result = await runTicketDag(ticketId, dagDeps);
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

  if (!result.success) {
    return result;
  }

  // The DAG succeeded locally. Never finalize `passed` before the GitHub CI
  // check gate on the PR's exact head SHA has succeeded.
  if (hasGitHub && prInfo?.prNumber !== undefined) {
    const headSha =
      prInfo.headSha ??
      (await resolvePullRequestHeadSha(
        resolved.repo as string,
        prInfo.prNumber,
        githubToken as string,
        factories.fetchFn ?? globalThis.fetch,
      ));
    const gate = await waitForCiChecks({
      repo: resolved.repo as string,
      headSha,
      prNumber: prInfo.prNumber,
      token: githubToken as string,
      ...(factories.fetchFn !== undefined ? { fetchFn: factories.fetchFn } : {}),
    });
    console.log(JSON.stringify({
      ticketId,
      ciGate: {
        passed: gate.passed,
        headSha: gate.headSha,
        ...(gate.passed ? {} : { stoppedReason: gate.stoppedReason }),
        codeReview: gate.codeReview,
      },
    }));
    if (!gate.passed) {
      await markRunFailed(resolved.runStore, ticketId);
      return { started: true, ticketId, success: false, stoppedReason: gate.stoppedReason };
    }
    await markRunPassed(resolved.runStore, ticketId);
    return prInfo.prUrl !== undefined ? { ...result, prUrl: prInfo.prUrl } : result;
  }

  return result;
}

async function markRunPassed(runStore: RunStore | undefined, ticketId: string): Promise<void> {
  if (!runStore) return;
  await runStore.upsertRun(ticketId, { status: 'passed', finishedAt: new Date().toISOString() });
}

async function markRunFailed(runStore: RunStore | undefined, ticketId: string): Promise<void> {
  if (!runStore) return;
  await runStore.upsertRun(ticketId, { status: 'failed', finishedAt: new Date().toISOString() });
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
