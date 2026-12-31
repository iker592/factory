/**
 * Run-ticket entrypoint: admit one ticket, then execute its DAG.
 * Refuses the ticket when month-to-date HF spend plus the next call's
 * estimate would pass the monthly cap. The executor is built with hfSpend,
 * so a running DAG stops with run_done when a later call would pass the cap.
 *
 * Production deps persist runs/{runId} + events to Firestore and upload
 * node results to gs://iker-factory-transcripts (or GCS_BUCKET).
 *
 * Verification wiring (fail-closed):
 * - `verifyCi` is wired into the DAG runner so AFTER each DAG attempt finishes
 *   (builder -> verifier -> reviewer) and BEFORE `passed` is ever written, the
 *   PR is created/reused via ensureGitHubPullRequest, the FRESH final head SHA
 *   is re-fetched from GitHub, and waitForCiChecks must be green on that exact
 *   SHA over all 6 REQUIRED_CI_CHECKS. A missing/empty GITHUB_TOKEN fails the
 *   gate closed ('Missing GITHUB_TOKEN: cannot verify GitHub CI checks'), so
 *   the run is finalized as `failed`, NEVER `passed`.
 * - `verifyLocal` (the real local CI commands) is wired in `local` execution
 *   mode; in `gke` mode the pod runs remotely and the mandatory GitHub CI gate
 *   covers every real CI job. Both modes enforce the repair loop + spend cap.
 */

import {
  DagValidator,
  MIN_RECONCILE_AGE_MS,
  RealNotionClient,
  buildTicketDagFromTicket,
  createCloudStorageTranscriptStore,
  createFirestoreRunPersistence,
  createFirestoreTicketGuard,
  createTicketRoleRuntimes,
  defaultTicketDag,
  ensureGitHubPullRequest,
  generateTraceId,
  previousUtcMonthId,
  readBotyExecutionMode,
  resolvePullRequestHeadSha,
  resolveTicketRepo,
  runLocalVerification,
  runTicketDag,
  ticketBranchName,
  utcMonthId,
  waitForCiChecks,
} from '@factory/sdk';
import type {
  CheckGateOutcome,
  EventSink,
  LocalVerifyResult,
  NotionClient,
  Runtime,
  RunStore,
  RunSummaryDoc,
  TicketDagDeps,
  TicketRunResult,
  TranscriptStore,
  UnknownReservation,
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
    context?: {
      repo: string;
      branch: string;
      baseBranch: string;
      traceId?: string;
      guard?: TicketDagDeps['guard'];
    },
  ) => Map<string, Runtime>;
  createNotionClient?: () => NotionClient | null;
  fetchFn?: typeof fetch;
  /** Injectable local CI verifier (real CI commands judged by exit codes). */
  createVerifyLocal?: () => (() => Promise<LocalVerifyResult>) | undefined;
  /** Injectable GitHub CI gate factory (PR + fresh head SHA + check-runs gate). */
  createVerifyCi?: () =>
    | ((ticketId: string, onPrUrl?: (prUrl: string) => void) => Promise<CheckGateOutcome>)
    | undefined;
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

/**
 * Build the production GitHub CI gate hook for runTicketDag.
 *
 * Runs AFTER the builder finishes (inside the DAG repair loop, before any
 * `passed` write): creates or reuses the PR, ALWAYS re-fetches the PR's
 * current head.sha from GET /repos/{owner}/{repo}/pulls/{prNumber} so a stale
 * pre-build SHA is never checked, then waits for all REQUIRED_CI_CHECKS to go
 * green on that exact fresh SHA.
 *
 * Fail-closed: a missing/empty GITHUB_TOKEN returns NOT passed with a clear
 * reason, so the run can never be recorded as `passed` without verified CI.
 */
function buildVerifyCi(
  ticketId: string,
  resolved: TicketDagDeps,
  factories: ProductionStorageFactories,
): (id: string, onPrUrl?: (prUrl: string) => void) => Promise<CheckGateOutcome> {
  return async (id: string, onPrUrl?: (prUrl: string) => void): Promise<CheckGateOutcome> => {
    const githubToken = process.env['GITHUB_TOKEN']?.trim();
    if (!githubToken) {
      // Fail closed: no token means CI cannot be verified, so this is NOT passed.
      console.log(JSON.stringify({ ticketId: id, ciGate: { passed: false, reason: 'missing_github_token' } }));
      return {
        passed: false,
        headSha: '',
        stoppedReason: 'ci_failed',
        missingChecks: [],
        notPassedChecks: [],
        codeReview: {
          status: 'missing',
          conclusion: null,
          reviewPosted: false,
          findings: ['Missing GITHUB_TOKEN: cannot verify GitHub CI checks'],
          note: 'Missing GITHUB_TOKEN: cannot verify GitHub CI checks',
        },
      };
    }
    if (!resolved.repo || !resolved.branch) {
      return {
        passed: false,
        headSha: '',
        stoppedReason: 'ci_failed',
        missingChecks: [],
        notPassedChecks: [],
        codeReview: {
          status: 'missing',
          conclusion: null,
          reviewPosted: false,
          findings: ['Missing repo/branch: cannot open a PR to verify GitHub CI checks'],
          note: 'Missing repo/branch: cannot open a PR to verify GitHub CI checks',
        },
      };
    }

    const title = resolved.title?.trim() || `boty: ${id}`;
    const summary = await readSummaryFromTranscripts(id, resolved.transcriptStore);
    const pr = await ensureGitHubPullRequest({
      repo: resolved.repo,
      branch: resolved.branch,
      ...(resolved.baseBranch !== undefined ? { baseBranch: resolved.baseBranch } : {}),
      title,
      body: buildPrBody(id, title, summary),
      token: githubToken,
      ...(factories.fetchFn !== undefined ? { fetchFn: factories.fetchFn } : {}),
    });

    if (pr.prUrl) {
      // Surface the PR URL to runTicket so a successful result carries prUrl.
      onPrUrl?.(pr.prUrl);
      console.log(JSON.stringify({
        ticketId: id,
        prUrl: pr.prUrl,
        prCreated: pr.created,
        prReused: pr.reused,
      }));
      const notionClient = resolveNotionClient(factories);
      if (notionClient) {
        await notionClient.updateTicket(id, {
          status: 'PR open',
          pr: pr.prUrl,
          runId: id,
        });
      }
    }

    if (pr.skippedReason !== undefined || pr.prNumber === undefined) {
      // No PR could be opened (e.g. branch not pushed yet): CI cannot be
      // verified, so this is NOT passed — feed it back to the builder.
      return {
        passed: false,
        headSha: pr.headSha ?? '',
        stoppedReason: 'ci_failed',
        missingChecks: [],
        notPassedChecks: [],
        codeReview: {
          status: 'missing',
          conclusion: null,
          reviewPosted: false,
          findings: [`No pull request available (${pr.skippedReason ?? 'no_pr_number'}): cannot verify GitHub CI checks`],
          note: `No pull request available (${pr.skippedReason ?? 'no_pr_number'})`,
        },
      };
    }

    // Always re-fetch the PR's CURRENT head SHA after the builder finished so
    // a stale pre-build SHA is NEVER checked.
    const headSha = await resolvePullRequestHeadSha(
      resolved.repo,
      pr.prNumber,
      githubToken,
      factories.fetchFn ?? globalThis.fetch,
    );
    // Polling knobs are injectable so tests can drive the CI gate without
    // waiting on real 30s poll intervals; production defaults apply otherwise.
    const ciPollIntervalMs = Number(process.env['BOTY_CI_POLL_INTERVAL_MS']);
    const ciTimeoutMs = Number(process.env['BOTY_CI_TIMEOUT_MS']);
    const gate = await waitForCiChecks({
      repo: resolved.repo,
      headSha,
      prNumber: pr.prNumber,
      token: githubToken,
      ...(Number.isFinite(ciPollIntervalMs) && ciPollIntervalMs > 0 ? { pollIntervalMs: ciPollIntervalMs } : {}),
      ...(Number.isFinite(ciTimeoutMs) && ciTimeoutMs > 0 ? { timeoutMs: ciTimeoutMs } : {}),
      ...(factories.fetchFn !== undefined ? { fetchFn: factories.fetchFn } : {}),
    });
    console.log(JSON.stringify({
      ticketId: id,
      ciGate: {
        passed: gate.passed,
        headSha: gate.headSha,
        ...(gate.passed ? {} : { stoppedReason: gate.stoppedReason }),
        codeReview: gate.codeReview,
      },
    }));
    return gate;
  };
}

export async function runTicket(
  ticketId: string,
  deps?: TicketDagDeps,
  factories: ProductionStorageFactories = {},
): Promise<TicketRunResult> {
  const resolved = deps ?? (await productionDeps(ticketId, factories));

  // Local verification is explicit: injected via factories or provided in deps.
  // It never runs implicitly against an arbitrary repoPath. In `local`
  // execution mode the real CI commands run here; in `gke` mode the pod runs
  // remotely and the mandatory GitHub CI gate covers every real CI job.
  const verifyLocal =
    resolved.verifyLocal ??
    factories.createVerifyLocal?.() ??
    (readBotyExecutionMode() === 'local'
      ? (): Promise<LocalVerifyResult> => runLocalVerification({ repoPath: resolved.repoPath })
      : undefined);

  // The GitHub CI gate runs INSIDE the DAG repair loop: after each DAG attempt
  // finishes and BEFORE finalizeRun(..., 'passed') is ever written. It fails
  // closed when GITHUB_TOKEN is missing, so a run is never recorded as passed
  // before PR + GitHub CI checks are green on the fresh head SHA.
  const injectedVerifyCi = factories.createVerifyCi?.();
  const verifyCi =
    resolved.verifyCi ??
    (injectedVerifyCi !== undefined
      ? (id: string, onPrUrl?: (prUrl: string) => void): Promise<CheckGateOutcome> =>
          injectedVerifyCi(id, onPrUrl)
      : buildVerifyCi(ticketId, resolved, factories));

  // Capture the PR URL when the GitHub CI gate opens/reuses a PR so a
  // successful run surfaces prUrl in its TicketRunResult.
  let capturedPrUrl: string | undefined;
  const onPrUrl = (prUrl: string): void => {
    capturedPrUrl = prUrl;
  };

  const dagDeps: TicketDagDeps = {
    ...resolved,
    ...(verifyLocal !== undefined ? { verifyLocal } : {}),
    verifyCi,
    onPrUrl,
  };
  const result = await runTicketDag(ticketId, dagDeps);
  const finalResult: TicketRunResult = withCapturedPrUrl(result, capturedPrUrl);
  // ALWAYS emit exactly one single-line JSON result summary on stdout, on
  // success as well as on failure/not-started, so the Cloud Run Job log (and
  // the entrypoint) can always tell what happened.
  console.log(JSON.stringify(resultSummary(finalResult)));
  return finalResult;
}

/**
 * Attach the PR URL captured by the GitHub CI gate to a successful result, so
 * a passing run always surfaces `prUrl` even when the gate opened the PR.
 */
function withCapturedPrUrl(result: TicketRunResult, capturedPrUrl: string | undefined): TicketRunResult {
  if (!result.started || !result.success) return result;
  const prUrl = result.prUrl ?? capturedPrUrl;
  return prUrl !== undefined ? { ...result, prUrl } : result;
}

/**
 * The single-line JSON result summary printed when `runTicket` finishes.
 * `ok` is the CLI exit decision, so a log reader never has to re-derive it.
 */
export function resultSummary(result: TicketRunResult): Record<string, unknown> {
  const base: Record<string, unknown> = {
    type: 'run_ticket_result',
    ticketId: result.ticketId,
    started: result.started,
    ok: !shouldExitNonZero(result),
  };
  if (!result.started) {
    return {
      ...base,
      reason: result.reason,
      monthToDateUsd: result.monthToDateUsd,
      estimateUsd: result.estimateUsd,
      capUsd: result.capUsd,
    };
  }
  if (!result.success) {
    return {
      ...base,
      success: false,
      ...(result.stoppedReason !== undefined ? { stoppedReason: result.stoppedReason } : {}),
      ...(result.failureReason !== undefined ? { failureReason: result.failureReason } : {}),
      ...(result.unsettledNodes !== undefined ? { unsettledNodes: result.unsettledNodes } : {}),
    };
  }
  return {
    ...base,
    success: true,
    ...(result.prUrl !== undefined ? { prUrl: result.prUrl } : {}),
  };
}

/**
 * True when the CLI should exit non-zero for this ticket result: admission was
 * refused, the DAG failed, or any DAG node was left unsettled (still
 * `pending`/`running`/`ready`) when the run finished.
 */
export function shouldExitNonZero(result: TicketRunResult): boolean {
  if (!result.started) return true;
  if (result.success === false) return true;
  // A successful DAG that still left nodes unsettled is NOT a success.
  const unsettled = (result as { unsettledNodes?: string[] }).unsettledNodes;
  return (unsettled?.length ?? 0) > 0;
}

/**
 * True when a `run-ticket` invocation must exit non-zero because it produced
 * no result JSON at all (e.g. the process died before printing a summary).
 */
export function shouldExitNonZeroForMissingResult(result: TicketRunResult | undefined): boolean {
  return result === undefined;
}

/**
 * A pod can never outlive its Job's `activeDeadlineSeconds` (900s) plus a 30s
 * grace, so a reservation older than that is necessarily past its deadline.
 */
const POD_MAX_LIFETIME_MS = 900_000 + 30_000;

/**
 * Confirm a `usageUnknown` reservation's K8s Job is really gone before
 * reconcile may settle or release it. A reservation past the pod's maximum
 * lifetime is confirmed gone; a younger one is never confirmed here, so
 * reconcile leaves it untouched (its pod may still be alive and spending).
 */
export function buildJobGoneCheck(now: Date): (call: UnknownReservation) => boolean {
  return (call: UnknownReservation): boolean => {
    const tsMs = call.ts === undefined ? Number.NaN : Date.parse(call.ts);
    if (!Number.isFinite(tsMs)) return false;
    return now.getTime() - tsMs >= POD_MAX_LIFETIME_MS;
  };
}

/**
 * Reconcile `usageUnknown` reservations for the current AND previous month at
 * startup, so a timed-out pod's hold is never stuck against the cap forever
 * (including across a year boundary: 2027-01 -> 2026-12).
 *
 * Never throws: a reconcile failure must not stop a ticket run.
 */
export async function reconcileSpendAtStartup(
  guard: TicketDagDeps['guard'],
  now: Date = new Date(),
): Promise<void> {
  const months = [utcMonthId(now), previousUtcMonthId(now)];
  for (const month of months) {
    try {
      const result = await guard.reconcileUnknownReservations({
        month,
        maxAgeMs: MIN_RECONCILE_AGE_MS,
        isJobGone: buildJobGoneCheck(now),
      });
      if (result.settled.length > 0 || result.released.length > 0) {
        console.log(JSON.stringify({ type: 'spend_reconcile', month, ...result }));
      }
    } catch (err) {
      console.error(JSON.stringify({
        type: 'spend_reconcile_failed',
        month,
        error: err instanceof Error ? err.message : String(err),
      }));
    }
  }
}

/**
 * A run can never legitimately stay `running` longer than this: the longest
 * ticket DAG (builder 600s + verifier 600s + reviewer 300s, plus repair
 * attempts and CI waits) is well under 45 minutes. Anything older whose runner
 * is gone is stale.
 */
export const RUN_MAX_LIFETIME_MS = 45 * 60 * 1000;

/** Default `isExecutionGone`: a run older than the max lifetime is gone. */
export function buildExecutionGoneCheck(
  now: Date,
  maxLifetimeMs: number = RUN_MAX_LIFETIME_MS,
): (run: { runId: string; doc: Partial<RunSummaryDoc> }) => boolean {
  return (run: { runId: string; doc: Partial<RunSummaryDoc> }): boolean => {
    const createdAt = run.doc.createdAt;
    const createdMs = createdAt === undefined ? Number.NaN : Date.parse(createdAt);
    if (!Number.isFinite(createdMs)) return false;
    return now.getTime() - createdMs >= maxLifetimeMs;
  };
}

export interface SweepStaleRunningRunsOptions {
  /** The ticket currently being started: never swept. */
  currentTicketId?: string;
  now?: Date;
  /** Injectable "the runner/execution is confirmed gone" check. */
  isExecutionGone?: (run: { runId: string; doc: Partial<RunSummaryDoc> }) => boolean;
  maxLifetimeMs?: number;
}

/**
 * Fail every run left in `status: 'running'` whose runner is confirmed gone,
 * so a run whose runner exited without finalizing is NEVER stuck `running`
 * forever (the proof #1 regression: run 4476a024-... stayed `running`).
 *
 * A run is swept only when `isExecutionGone` confirms it (default: its
 * `createdAt` is older than `RUN_MAX_LIFETIME_MS`, 45 minutes). The ticket
 * currently being started is always excluded.
 *
 * Never throws: a sweep failure must not stop a ticket run.
 */
export async function sweepStaleRunningRuns(
  runStore: RunStore | undefined,
  options: SweepStaleRunningRunsOptions = {},
): Promise<Array<{ runId: string; failureReason: string }>> {
  const swept: Array<{ runId: string; failureReason: string }> = [];
  if (!runStore?.listRunningRuns) return swept;
  const now = options.now ?? new Date();
  const isGone =
    options.isExecutionGone ??
    buildExecutionGoneCheck(now, options.maxLifetimeMs ?? RUN_MAX_LIFETIME_MS);
  let running: Array<{ runId: string; doc: Partial<RunSummaryDoc> }>;
  try {
    running = await runStore.listRunningRuns();
  } catch (err) {
    console.error(JSON.stringify({
      type: 'stale_running_runs_sweep_failed',
      error: err instanceof Error ? err.message : String(err),
    }));
    return swept;
  }
  for (const run of running) {
    if (run.doc.status !== 'running') continue;
    if (options.currentTicketId !== undefined && run.runId === options.currentTicketId) continue;
    if (!isGone(run)) continue;
    const failureReason = 'stale_running_run: runner exited without finalizing';
    try {
      await runStore.upsertRun(run.runId, {
        status: 'failed',
        finishedAt: now.toISOString(),
        failureReason,
      });
      swept.push({ runId: run.runId, failureReason });
    } catch (err) {
      console.error(JSON.stringify({
        type: 'stale_running_run_sweep_failed',
        runId: run.runId,
        error: err instanceof Error ? err.message : String(err),
      }));
    }
  }
  if (swept.length > 0) {
    console.log(JSON.stringify({
      type: 'stale_running_runs_swept',
      count: swept.length,
      runs: swept,
    }));
  }
  return swept;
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

  // Reconcile usageUnknown holds for the current and previous month so a
  // timed-out pod's reservation is never stuck against the cap forever.
  await reconcileSpendAtStartup(guardDeps.guard);

  // Fail any run left `running` by a runner that exited without finalizing it
  // (never the ticket we are about to start). Non-fatal: a sweep failure must
  // not stop this ticket run.
  await sweepStaleRunningRuns(runStore, { currentTicketId: ticketId });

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
  // One trace id per ticket run: shared by every GKE pod and persisted on
  // runs/{runId} so factory-ui can link straight to Cloud Trace Explorer.
  const traceId = process.env['BOTY_TRACE_ID']?.trim() || generateTraceId();
  // The guard is handed to the GKE runtimes so each pod reserves its own
  // cost limit (min($0.25, what's left)) BEFORE the pod starts.
  const roleRuntimes = factories.createRoleRuntimes
    ? factories.createRoleRuntimes(ticketId, {
        repo,
        branch,
        baseBranch,
        traceId,
        guard: guardDeps.guard,
      })
    : createTicketRoleRuntimes(ticketId, {
        repo,
        branch,
        baseBranch,
        traceId,
        guard: guardDeps.guard,
      });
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
    traceId,
  };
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
      // No result JSON at all is a failure too: the entrypoint must never
      // report success for a run that produced nothing.
      if (shouldExitNonZero(result) || shouldExitNonZeroForMissingResult(result)) {
        process.exitCode = 1;
      }
    })
    .catch((err: unknown) => {
      // Even a crash must leave ONE single-line result JSON in the log, so the
      // entrypoint (and any log reader) can always tell what happened.
      console.log(JSON.stringify({
        type: 'run_ticket_result',
        ticketId,
        started: true,
        ok: false,
        success: false,
        failureReason: `runner_error: ${err instanceof Error ? err.message : String(err)}`,
      }));
      console.error('Run ticket failed:', err);
      process.exit(1);
    });
}
