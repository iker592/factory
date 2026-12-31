/**
 * Ticket admission against the HF monthly cap, then a real DagExecutor.
 * Refuses before any DAG work when month-to-date plus the next call's
 * estimate would pass the cap. The executor receives the same guard as hfSpend,
 * so a running DAG stops with run_done when a later call would pass the cap.
 */

import { DagExecutor } from './dag-executor.js';
import type { DagSpec, NodeExecution } from './dag-types.js';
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
  sanitizeK8sName,
  type GkeBotyRunnerConfig,
} from './gke-boty-runner.js';
import type { NotionTicket } from './notion-client.js';
import {
  REQUIRED_CI_CHECKS,
  runLocalVerification,
  type CheckGateOutcome,
  type LocalVerifyResult,
} from './verify-gate.js';
import type { EventSink, TranscriptStore } from './storage.js';
import type { RunStore, RunSummaryDoc } from './storage-gcp.js';
import { randomBytes } from 'crypto';
import { exportVerifyCheckSpans, type VerifyCheckSpanInput } from './otel-trace.js';

export const DEFAULT_TICKET_REPO = 'iker592/factory';
const GITHUB_OWNER_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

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

/**
 * Normalize a Notion ticket repo string to `owner/name`.
 * Falls back to `iker592/factory` when unset or malformed.
 */
export function resolveTicketRepo(
  rawRepo?: string,
  fallback: string = DEFAULT_TICKET_REPO,
): string {
  const trimmed = rawRepo?.trim();
  if (!trimmed) return fallback;
  const withoutUrl = trimmed
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '');
  return GITHUB_OWNER_REPO_RE.test(withoutUrl) ? withoutUrl : fallback;
}

/** Deterministic shared git branch name for a ticket's GKE pods. */
export function ticketBranchName(ticketId: string): string {
  return `boty/ticket-${sanitizeK8sName(ticketId, 32)}`;
}

/**
 * Generate one 32-char lowercase hex trace id per ticket run.
 * Every pod of the ticket (builder/verifier/reviewer) shares this ONE trace.
 */
export function generateTraceId(): string {
  return randomBytes(16).toString('hex');
}

export interface CreateTicketRoleRuntimesOptions {
  executionMode?: BotyExecutionMode;
  gkeConfig?: GkeBotyRunnerConfig;
  gkeRunner?: GkeBotyRunner;
  repo?: string;
  branch?: string;
  baseBranch?: string;
  githubSecretName?: string;
  /** 32-char lowercase hex trace id shared by every pod of the ticket run. */
  traceId?: string;
  /** Run id recorded on the pod (defaults to the ticket id). */
  runId?: string;
  /** Spend guard used to reserve each pod's cost limit up front. */
  guard?: HfSpendGuard;
  /** Per-pod cost ceiling (default $0.25, further limited by what's left). */
  podMaxCostUsd?: number;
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
            ...(modelCfg.providerSuffix !== undefined
              ? { providerSuffix: modelCfg.providerSuffix }
              : {}),
            baseUrl: modelCfg.baseUrl,
            ...(options.repo !== undefined ? { repo: options.repo } : {}),
            ...(options.branch !== undefined ? { branch: options.branch } : {}),
            ...(options.baseBranch !== undefined ? { baseBranch: options.baseBranch } : {}),
            ...(options.githubSecretName !== undefined
              ? { githubSecretName: options.githubSecretName }
              : {}),
            ...(options.traceId !== undefined ? { traceId: options.traceId } : {}),
            ...(options.runId !== undefined ? { runId: options.runId } : {}),
            ...(options.guard !== undefined ? { guard: options.guard } : {}),
            ...(options.podMaxCostUsd !== undefined
              ? { podMaxCostUsd: options.podMaxCostUsd }
              : {}),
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
  /** Optional ticket title recorded in runs/{runId} and PR metadata. */
  title?: string;
  /** Optional GitHub owner/repo for GKE workspace + PR creation. */
  repo?: string;
  /** Optional shared git branch for GKE workspace + PR creation. */
  branch?: string;
  /** Optional base branch for GKE workspace + PR creation (default 'main'). */
  baseBranch?: string;
  /** When set, board events are dual-written (Firestore in production). */
  eventSink?: EventSink;
  /** When set, node results are uploaded (GCS in production). */
  transcriptStore?: TranscriptStore;
  /** When set, runs/{runId} is upserted at start and finish. */
  runStore?: RunStore;
  /** Optional GitHub CI gate hook (check runs on the PR's exact head SHA). */
  verifyCi?: (
    ticketId: string,
    onPrUrl?: (prUrl: string) => void,
  ) => Promise<CheckGateOutcome>;
  /** Called when the GitHub CI gate opened/reused a PR, so runTicket can surface prUrl. */
  onPrUrl?: (prUrl: string) => void;
  /** Max repair attempts when local verification or CI checks fail (default 2). */
  maxRepairAttempts?: number;
  /** Injectable local CI verifier (runs the real CI commands when provided). */
  verifyLocal?: () => Promise<LocalVerifyResult>;
  /**
   * Optional 32-char lowercase hex trace id for this ticket run. When omitted
   * one is generated per run and persisted on runs/{runId} so factory-ui can
   * link straight to Cloud Trace Explorer.
   */
  traceId?: string;
  /**
   * When true, runLocalVerification executes the real CI commands in repoPath.
   * Local verification ONLY runs when explicitly enabled (verifyLocal provided
   * or verifyLocalCi set); unit tests with temp repoPaths stay unaffected.
   */
  verifyLocalCi?: boolean;
}

export type TicketRunResult =
  | { started: true; ticketId: string; success: true; prUrl?: string }
  | {
      started: true;
      ticketId: string;
      success: false;
      stoppedReason?:
        | 'budget_exceeded'
        | 'dag_failed'
        | 'ci_timeout'
        | 'ci_failed';
      /** Why the run failed (also written to runs/{runId}.failureReason). */
      failureReason?: string;
      /** DAG nodes that never reached a terminal state (pending/running). */
      unsettledNodes?: string[];
    }
  | {
      started: false;
      ticketId: string;
      reason: 'budget_exceeded';
      monthToDateUsd: number;
      estimateUsd: number;
      capUsd: number;
    };

/**
 * DAG node ids that never reached a terminal state. A node still `pending` or
 * `running` when the executor returns means the run did NOT settle: the runner
 * must exit non-zero and the run must be marked `failed`, never left `running`.
 */
export function unsettledNodeIds(executions: Map<string, NodeExecution>): string[] {
  const unsettled: string[] = [];
  for (const [nodeId, execution] of executions) {
    if (execution.status !== 'success' && execution.status !== 'failed' && execution.status !== 'skipped') {
      unsettled.push(nodeId);
    }
  }
  return unsettled.sort();
}

/**
 * The `stoppedReason` values that already fully describe a failure. For these
 * the `TicketRunResult` shape stays EXACTLY as it always was (no extra keys),
 * so every existing caller/test keeps working; the human-readable
 * `failureReason` is still persisted on `runs/{runId}` via `finalizeRun`.
 */
const STANDARD_STOPPED_REASONS: ReadonlySet<string> = new Set([
  'budget_exceeded',
  'dag_failed',
  'ci_timeout',
  'ci_failed',
]);

/**
 * Build a failed `TicketRunResult`. `failureReason` / `unsettledNodes` are only
 * attached when they carry information the standard `stoppedReason` does not
 * (a non-standard reason, or DAG nodes that never settled).
 */
type StandardStoppedReason = 'budget_exceeded' | 'dag_failed' | 'ci_timeout' | 'ci_failed';

function failedResult(
  ticketId: string,
  stoppedReason: StandardStoppedReason,
  failureReason: string,
  unsettledNodes?: string[],
): TicketRunResult {
  const hasUnsettled = unsettledNodes !== undefined && unsettledNodes.length > 0;
  const attach = hasUnsettled || !STANDARD_STOPPED_REASONS.has(stoppedReason);
  return {
    started: true,
    ticketId,
    success: false,
    stoppedReason,
    ...(attach ? { failureReason } : {}),
    ...(hasUnsettled ? { unsettledNodes } : {}),
  };
}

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

export interface RepairFeedback {
  attempt: number;
  source: 'local_verification' | 'github_ci';
  failedChecks: string[];
  errorOutput: string;
}

/** Feed failing checks + error output back to the builder in the next prompt. */
export function buildRepairTask(baseTask: string, feedback: RepairFeedback): string {
  return [
    baseTask,
    '',
    `## Repair attempt ${feedback.attempt}`,
    `The previous verification failed (${feedback.source}). Fix these failing checks:`,
    ...feedback.failedChecks.map(name => `- ${name}`),
    '',
    'Error output:',
    '```',
    feedback.errorOutput.slice(0, 4000),
    '```',
    'Fix the failures, re-run the real CI commands locally, and commit.',
  ].join('\n');
}

/** Rebuild the DAG with repair feedback injected into the builder task. */
export function applyRepairFeedback(dag: DagSpec, feedback: RepairFeedback): DagSpec {
  return {
    ...dag,
    nodes: dag.nodes.map(node =>
      node.id === 'builder' ? { ...node, task: buildRepairTask(node.task, feedback) } : node,
    ),
  };
}

function localFailureSummary(result: LocalVerifyResult): string {
  // Preserve BOTH stdout and stderr: mypy writes its type errors to stdout,
  // so dropping stdout whenever stderr is non-empty would hide real failures.
  return result.failures
    .map(failure => {
      const output = [failure.stdout, failure.stderr].filter(Boolean).join('\n');
      return `$ ${failure.command} (exit ${failure.exitCode})\n${output}`;
    })
    .join('\n\n')
    .slice(0, 8000);
}

/**
 * Admit the ticket, then execute its DAG on a DagExecutor that carries hfSpend.
 * success is false when the DAG fails or stops for budget_exceeded.
 */
async function executeTicketDag(
  ticketId: string,
  deps: TicketDagDeps,
  dag: DagSpec,
): Promise<Awaited<ReturnType<DagExecutor['execute']>>> {
  return await new DagExecutor({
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
  }).execute(dag);
}

/**
 * Fail-safe verify/CI check span export: never throws, never slows a run.
 * Errors are swallowed so telemetry can never fail a ticket.
 */
async function exportVerifyChecks(
  traceId: string,
  ticketId: string,
  checks: VerifyCheckSpanInput[],
): Promise<void> {
  if (checks.length === 0) return;
  try {
    await exportVerifyCheckSpans({
      traceId,
      checks,
      ticketId,
      runId: ticketId,
      ...(process.env['GCP_PROJECT_ID']?.trim()
        ? { projectId: process.env['GCP_PROJECT_ID'].trim() }
        : {}),
    });
  } catch {
    // Telemetry is best-effort: never fail or slow a ticket run.
  }
}

/** One `boty.verify_check` span per GitHub CI check in the gate outcome. */
function ciGateChecks(gate: CheckGateOutcome): VerifyCheckSpanInput[] {
  if (gate.passed) {
    return REQUIRED_CI_CHECKS.map(name => ({ name, conclusion: 'success' }));
  }
  const failed = new Set([...gate.missingChecks, ...gate.notPassedChecks]);
  return REQUIRED_CI_CHECKS.map(name => ({
    name,
    conclusion: failed.has(name) ? 'failure' : 'success',
  }));
}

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

  const repo = deps.repo ?? resolveRunRepo(deps.repoPath);
  // One trace id per ticket run: persisted on runs/{runId} so factory-ui can
  // link straight to Cloud Trace Explorer, and shared by every GKE pod.
  const traceId = deps.traceId?.trim() || generateTraceId();
  if (deps.runStore) {
    const summary: RunSummaryDoc = {
      title: deps.title ?? ticketId,
      repo,
      status: 'running',
      createdAt: new Date().toISOString(),
      ticketId,
      traceId,
    };
    await deps.runStore.upsertRun(ticketId, summary);
  }

  const maxRepairAttempts = deps.maxRepairAttempts ?? 2;
  let currentDag = deps.dag;
  // Run-wide token totals so the run summary reports the cache hit rate.
  let totalInputTokens = 0;
  let totalCachedInputTokens = 0;
  let gatePrUrl: string | undefined;
  // Every local verify check span and GitHub CI check span is accumulated
  // across the whole run and exported ONCE at the end (bounded total time).
  const pendingChecks: VerifyCheckSpanInput[] = [];

  try {
  for (let repairAttempt = 0; ; repairAttempt += 1) {
    const execution = await executeTicketDag(ticketId, deps, currentDag);
    for (const event of execution.events) {
      if (event.type !== 'model_call' || !event.data) continue;
      const input = event.data['inputTokens'];
      const cached = event.data['cachedInputTokens'];
      if (typeof input === 'number') totalInputTokens += input;
      if (typeof cached === 'number') totalCachedInputTokens += cached;
    }
    const cacheHitRate =
      totalInputTokens === 0 ? 0 : totalCachedInputTokens / totalInputTokens;

    // A DAG that returns with nodes still pending/running did NOT settle: the
    // run must be marked failed (never left `running`) and the CLI must exit
    // non-zero, even if the executor reported success.
    const unsettled = unsettledNodeIds(execution.nodeExecutions);
    if (unsettled.length > 0) {
      const failureReason = `unsettled_dag_nodes: ${unsettled.join(',')}`;
      await finalizeRun(deps.runStore, ticketId, 'failed', cacheHitRate, failureReason);
      return failedResult(ticketId, 'dag_failed', failureReason, unsettled);
    }

    if (execution.stoppedReason === 'budget_exceeded') {
      const failureReason = 'budget_exceeded';
      await finalizeRun(deps.runStore, ticketId, 'failed', cacheHitRate, failureReason);
      return failedResult(ticketId, 'budget_exceeded', failureReason);
    }

    if (!execution.success) {
      const failureReason = 'dag_failed';
      await finalizeRun(deps.runStore, ticketId, 'failed', cacheHitRate, failureReason);
      return failedResult(ticketId, 'dag_failed', failureReason);
    }

    // Local verification runs the REAL CI commands; any non-zero exit code fails.
    // It only runs when explicitly enabled (injected verifier or verifyLocalCi),
    // so a non-zero exit code can never be recorded as passed while unit tests
    // without a real repo/CI environment are left untouched.
    const local = deps.verifyLocal
      ? await deps.verifyLocal()
      : deps.verifyLocalCi === true
        ? await runLocalVerification({ repoPath: deps.repoPath })
        : null;
    if (local !== null) {
      pendingChecks.push(...local.results.map(result => ({
        name: result.command,
        conclusion: result.exitCode === 0 ? 'passed' : 'failed',
        detail: `${result.stdout}\n${result.stderr}`,
      })));
    }
    if (local !== null && !local.passed) {
      if (repairAttempt >= maxRepairAttempts) {
        const failureReason = 'local_verification_failed';
        await finalizeRun(deps.runStore, ticketId, 'failed', cacheHitRate, failureReason);
        return failedResult(ticketId, 'ci_failed', failureReason);
      }
      const repairDecision = await deps.guard.decide(deps.nextCall);
      if (!repairDecision.allowed) {
        const failureReason = 'budget_exceeded';
        await finalizeRun(deps.runStore, ticketId, 'failed', cacheHitRate, failureReason);
        return failedResult(ticketId, 'budget_exceeded', failureReason);
      }
      currentDag = applyRepairFeedback(deps.dag, {
        attempt: repairAttempt + 1,
        source: 'local_verification',
        failedChecks: local.failures.map(failure => failure.command),
        errorOutput: localFailureSummary(local),
      });
      continue;
    }

    // GitHub CI check gate on the PR's exact head SHA (when wired in).
    if (deps.verifyCi) {
      const gate = await deps.verifyCi(ticketId, prUrl => {
        gatePrUrl = prUrl;
        deps.onPrUrl?.(prUrl);
      });
      pendingChecks.push(...ciGateChecks(gate));
      if (!gate.passed) {
        if (gate.stoppedReason === 'ci_timeout') {
          const failureReason = 'ci_timeout';
          await finalizeRun(deps.runStore, ticketId, 'failed', cacheHitRate, failureReason);
          return failedResult(ticketId, 'ci_timeout', failureReason);
        }
        if (repairAttempt >= maxRepairAttempts) {
          const failureReason = 'ci_failed';
          await finalizeRun(deps.runStore, ticketId, 'failed', cacheHitRate, failureReason);
          return failedResult(ticketId, 'ci_failed', failureReason);
        }
        const repairDecision = await deps.guard.decide(deps.nextCall);
        if (!repairDecision.allowed) {
          const failureReason = 'budget_exceeded';
          await finalizeRun(deps.runStore, ticketId, 'failed', cacheHitRate, failureReason);
          return failedResult(ticketId, 'budget_exceeded', failureReason);
        }
        currentDag = applyRepairFeedback(deps.dag, {
          attempt: repairAttempt + 1,
          source: 'github_ci',
          failedChecks: [...gate.missingChecks, ...gate.notPassedChecks],
          errorOutput: JSON.stringify(gate.codeReview.findings).slice(0, 4000),
        });
        continue;
      }
    }

    // Both gates are green here: local verification (when configured) AND
    // verifyCi (when wired). This is the ONLY place `passed` is ever written,
    // so runStore sees 'running' -> 'failed' on any CI failure/timeout/budget
    // stop and NEVER 'passed' before GitHub CI is green.
    await finalizeRun(deps.runStore, ticketId, 'passed', cacheHitRate);
    return { started: true, ticketId, success: true, ...(gatePrUrl !== undefined ? { prUrl: gatePrUrl } : {}) };
  }
  } catch (err) {
    // The runner threw: the run must NEVER stay `running` once its runner is
    // gone, so mark it failed with the reason before rethrowing.
    const failureReason = `runner_error: ${err instanceof Error ? err.message : String(err)}`;
    await finalizeRun(deps.runStore, ticketId, 'failed', undefined, failureReason).catch(
      () => undefined,
    );
    throw err;
  } finally {
    // ONE export at the end of the run, on both pass and fail paths.
    await exportVerifyChecks(traceId, ticketId, pendingChecks);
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
  cacheHitRate?: number,
  failureReason?: string,
): Promise<void> {
  if (!runStore) return;
  await runStore.upsertRun(ticketId, {
    status,
    finishedAt: new Date().toISOString(),
    ...(cacheHitRate !== undefined ? { cacheHitRate } : {}),
    ...(failureReason !== undefined ? { failureReason } : {}),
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

export type TicketDagSource = Pick<NotionTicket, 'id' | 'title' | 'description'> & {
  repo?: string;
};

/**
 * Build a real ticket execution DAG from a Notion ticket.
 * Keeps prompts concise so small tickets stay fast and well under $1 spend.
 */
export function buildTicketDagFromTicket(ticket: TicketDagSource): DagSpec {
  const title = ticket.title.trim() || ticket.id;
  const description = ticket.description.trim() || '(no additional description provided)';
  const repo = resolveTicketRepo(ticket.repo);

  const builderTask = [
    `Ticket ${ticket.id}: ${title}`,
    `Repository: ${repo}`,
    '',
    'Description:',
    description,
    '',
    'Instructions:',
    '- Implement the requested change cleanly in /workspace.',
    '- Write and run unit tests covering the change.',
    '- Commit your changes cleanly to the current git branch before finishing.',
  ].join('\n');

  const verifierTask = [
    `Verify Ticket ${ticket.id}: ${title}`,
    `Repository: ${repo}`,
    '',
    'Description:',
    description,
    '',
    'Instructions:',
    '- Inspect the git diff on the current branch in /workspace.',
    '- Run the REAL CI commands and judge strictly by their exit codes:',
    '  TypeScript: `npm run typecheck`, `npm run lint`, `npm test`.',
    '  Python training & boty-bench: `mypy`, `ruff check`, `ruff format --check`, `pytest`.',
    '  Rust: `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo test --all`.',
    '  No-Vercel/Neon import checks per .github/workflows/ci.yml and .github/workflows/check-no-vercel.yml.',
    '- A non-zero exit code ALWAYS means failed: a mypy failure or any other failing command can NEVER be reported as passed.',
    '- Verify the implementation meets the ticket acceptance criteria. Fix any minor test or type issues if needed and commit.',
  ].join('\n');

  const reviewerTask = [
    `Lightweight review for Ticket ${ticket.id}: ${title}`,
    '',
    'Instructions:',
    '- Run `git diff origin/main...HEAD --stat` and briefly review the changes in /workspace.',
    '- Summarize what changed and what was verified in 3-5 concise bullet points for the PR description.',
    '- Keep this review fast and concise; do not make unnecessary edits.',
  ].join('\n');

  return {
    nodes: [
      {
        id: 'builder',
        role: 'builder',
        task: builderTask,
        fileScope: ['.'],
        inputs: [],
        budget: { maxAttempts: 1, timeoutMs: 600_000 },
      },
      {
        id: 'verifier',
        role: 'verifier',
        task: verifierTask,
        fileScope: ['.'],
        inputs: ['builder'],
        budget: { maxAttempts: 1, timeoutMs: 600_000 },
      },
      {
        id: 'reviewer',
        role: 'reviewer',
        task: reviewerTask,
        fileScope: ['.'],
        inputs: ['verifier'],
        budget: { maxAttempts: 1, timeoutMs: 300_000 },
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

export interface EnsureGitHubPrInput {
  repo: string;
  branch: string;
  baseBranch?: string;
  title: string;
  body: string;
  token: string;
  fetchFn?: typeof fetch;
}

export interface EnsureGitHubPrResult {
  created: boolean;
  reused: boolean;
  skippedReason?: 'branch_not_found' | 'no_commits_ahead';
  prUrl?: string;
  prNumber?: number;
  /** Exact head SHA of the PR (present when a PR was created or reused). */
  headSha?: string;
}

function encodeGitHubRef(ref: string): string {
  return ref.split('/').map(encodeURIComponent).join('/');
}

/**
 * Create a GitHub PR for `branch` against `baseBranch` when the branch exists
 * on GitHub with commits ahead, or reuse an existing open PR for that branch.
 */
export async function ensureGitHubPullRequest(
  input: EnsureGitHubPrInput,
): Promise<EnsureGitHubPrResult> {
  const fetchFn = input.fetchFn ?? globalThis.fetch;
  const baseBranch = input.baseBranch?.trim() || 'main';
  const headers: Record<string, string> = {
    Authorization: `Bearer ${input.token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'iker-factory-boty',
  };

  const compareUrl =
    `https://api.github.com/repos/${input.repo}/compare/` +
    `${encodeGitHubRef(baseBranch)}...${encodeGitHubRef(input.branch)}`;
  const compareResp = await fetchFn(compareUrl, { method: 'GET', headers });
  if (compareResp.status === 404) {
    return { created: false, reused: false, skippedReason: 'branch_not_found' };
  }
  if (!compareResp.ok) {
    const errText = await compareResp.text();
    throw new Error(`GitHub compare API failed (${compareResp.status}): ${errText}`);
  }
  const compareData = (await compareResp.json()) as { ahead_by?: number };
  if ((compareData.ahead_by ?? 0) <= 0) {
    return { created: false, reused: false, skippedReason: 'no_commits_ahead' };
  }

  const owner = input.repo.split('/')[0] ?? '';
  const listUrl =
    `https://api.github.com/repos/${input.repo}/pulls?state=open` +
    `&head=${encodeURIComponent(`${owner}:${input.branch}`)}` +
    `&base=${encodeURIComponent(baseBranch)}`;
  const listResp = await fetchFn(listUrl, { method: 'GET', headers });
  if (listResp.ok) {
    const existing = (await listResp.json()) as Array<{
      html_url?: string;
      number?: number;
      head?: { sha?: string };
    }>;
    const first = existing[0];
    if (first?.html_url) {
      return {
        created: false,
        reused: true,
        prUrl: first.html_url,
        ...(first.number !== undefined ? { prNumber: first.number } : {}),
        ...(first.head?.sha !== undefined ? { headSha: first.head.sha } : {}),
      };
    }
  }

  const createUrl = `https://api.github.com/repos/${input.repo}/pulls`;
  const createResp = await fetchFn(createUrl, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: input.title,
      head: input.branch,
      base: baseBranch,
      body: input.body,
    }),
  });
  if (!createResp.ok) {
    const errText = await createResp.text();
    throw new Error(`GitHub create PR failed (${createResp.status}): ${errText}`);
  }
  const createdPr = (await createResp.json()) as {
    html_url?: string;
    number?: number;
    head?: { sha?: string };
  };
  return {
    created: true,
    reused: false,
    ...(createdPr.html_url !== undefined ? { prUrl: createdPr.html_url } : {}),
    ...(createdPr.number !== undefined ? { prNumber: createdPr.number } : {}),
    ...(createdPr.head?.sha !== undefined ? { headSha: createdPr.head.sha } : {}),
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
  const model = process.env['HF_NEXT_MODEL'] ?? 'deepseek-ai/DeepSeek-V4.1-Flash-1214';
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
