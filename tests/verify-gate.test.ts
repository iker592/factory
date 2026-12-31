import { describe, expect, it } from 'vitest';
import path from 'path';
import {
  REQUIRED_CI_CHECKS,
  assertRequiredChecksInWorkflows,
  ciCommands,
  collectCodeReviewFindings,
  fetchAllCheckRuns,
  groupGithubActionsChecks,
  isRunPassed,
  judgeCheckRuns,
  resolvePullRequestHeadSha,
  runLocalVerification,
  waitForCiChecks,
  type CheckRunLike,
  type CiCommand,
  type CommandResult,
  type LocalVerifyResult,
} from '../packages/sdk/src/verify-gate.js';
import {
  applyRepairFeedback,
  buildRepairTask,
  runTicketDag,
} from '../packages/sdk/src/ticket-runner.js';
import { HfSpendGuard } from '../packages/sdk/src/hf-spend.js';
import { DocumentSpendLedger, MemorySpendDb } from '../packages/sdk/src/spend-ledger.js';
import type { DagSpec } from '../packages/sdk/src/dag-types.js';
import type { RunStore, RunSummaryDoc } from '../packages/sdk/src/storage-gcp.js';
import type {
  CompletionRequest,
  CompletionResponse,
  Runtime,
  StreamEvent,
} from '../packages/sdk/src/runtime.js';

const QWEN = 'Qwen/Qwen4-35B-A3B';
const HEAD_SHA = 'abc123def456';

class OkRuntime implements Runtime {
  readonly calls: string[] = [];

  getName(): string {
    return 'fake';
  }

  getModel(): string {
    return QWEN;
  }

  complete(_request: CompletionRequest): Promise<CompletionResponse> {
    this.calls.push('complete');
    return Promise.resolve({
      content: 'success',
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    });
  }
  streamComplete(
    request: CompletionRequest,
    _onEvent: (event: StreamEvent) => void,
  ): Promise<CompletionResponse> {
    return this.complete(request);
  }
}

class MemoryRuns implements RunStore {
  readonly runs = new Map<string, RunSummaryDoc>();
  upsertRun(runId: string, data: Partial<RunSummaryDoc>): Promise<void> {
    const existing = this.runs.get(runId);
    this.runs.set(runId, { ...existing, ...data } as RunSummaryDoc);
    return Promise.resolve();
  }
}

function ghRun(partial: Partial<CheckRunLike> & { name: string }): CheckRunLike {
  return {
    id: partial.id ?? 1,
    name: partial.name,
    status: partial.status ?? 'completed',
    conclusion: partial.conclusion !== undefined ? partial.conclusion : 'success',
    app: partial.app !== undefined ? partial.app : { slug: 'github-actions' },
    check_suite: partial.check_suite !== undefined ? partial.check_suite : { id: 100 },
    started_at: partial.started_at ?? '2026-12-10T00:00:00Z',
    completed_at: partial.completed_at ?? '2026-12-10T00:05:00Z',
  };
}

/** All six required checks green on one SHA. */
function allGreenRuns(suiteId: number = 100): CheckRunLike[] {
  return REQUIRED_CI_CHECKS.map((name, index) =>
    ghRun({ name, id: 1000 + index, check_suite: { id: suiteId } }),
  );
}

type FetchMock = (url: string) => Promise<Response>;

function mockFetch(mock: FetchMock): typeof fetch {
  return ((input: string | URL | Request): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    return mock(url);
  });
}

function jsonResponse(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
}

describe('REQUIRED_CI_CHECKS single source of truth', () => {
  it('lists exactly the six required GitHub check names', () => {
    expect([...REQUIRED_CI_CHECKS]).toEqual([
      'test-python',
      'test-typescript',
      'test-rust',
      'build-docker',
      'check-imports',
      'check-no-vercel',
    ]);
  });

  it('workflow-sync: every required check matches a job key in .github/workflows/*.yml', async () => {
    const workflowsDir = path.resolve(__dirname, '..', '.github', 'workflows');
    const result = await assertRequiredChecksInWorkflows(workflowsDir);
    expect(result.missing).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('workflow-sync fails when a required check has no workflow job', async () => {
    const readFile = (): Promise<string> =>
      Promise.resolve('jobs:\n  test-typescript:\n    runs-on: ubuntu-latest\n');
    const result = await assertRequiredChecksInWorkflows('/fake-dir', readFile);
    expect(result.ok).toBe(false);
    expect(result.missing).toContain('test-python');
    expect(result.missing).not.toContain('test-typescript');
  });
});

describe('local verifier judges strictly by exit codes', () => {
  it('defines the real CI commands from the workflows', () => {
    const names = ciCommands().map(command => command.name);
    expect(names).toContain('npm run typecheck');
    expect(names).toContain('npm run lint');
    expect(names).toContain('npm test');
    expect(names.some(name => name.startsWith('mypy'))).toBe(true);
    expect(names.some(name => name.includes('ruff check'))).toBe(true);
    expect(names.some(name => name.includes('ruff format --check'))).toBe(true);
    expect(names.some(name => name.startsWith('pytest'))).toBe(true);
    expect(names).toContain('cargo fmt --check');
    expect(names.some(name => name.includes('cargo clippy'))).toBe(true);
    expect(names.some(name => name.startsWith('cargo test'))).toBe(true);
    expect(names.some(name => name.includes('check-no-vercel'))).toBe(true);
    expect(names.some(name => name.includes('check-imports'))).toBe(true);
  });

  it('a mypy failure (non-zero exit code) can NEVER be recorded as passed', async () => {
    const runner = (cmd: CiCommand): Promise<CommandResult> =>
      Promise.resolve({
        command: cmd.name,
        exitCode: cmd.name.startsWith('mypy') ? 1 : 0,
        stdout: '',
        stderr: cmd.name.startsWith('mypy') ? 'src/training/x.py: error: Incompatible types' : '',
      });
    const result = await runLocalVerification({ repoPath: '/tmp', run: runner });
    expect(result.passed).toBe(false);
    expect(result.failures.map(failure => failure.command)).toEqual(['mypy (training)']);
  });

  it('passes only when every command exits zero', async () => {
    const runner = (cmd: CiCommand): Promise<CommandResult> =>
      Promise.resolve({ command: cmd.name, exitCode: 0, stdout: 'ok', stderr: '' });
    const result = await runLocalVerification({ repoPath: '/tmp', run: runner });
    expect(result.passed).toBe(true);
    expect(result.failures).toEqual([]);
  });
});

describe('GitHub check runs gate', () => {
  it('each required check missing -> not passed', () => {
    for (const missingName of REQUIRED_CI_CHECKS) {
      const runs = allGreenRuns().filter(run => run.name !== missingName);
      const judgement = judgeCheckRuns(runs);
      expect(judgement.passed).toBe(false);
      expect(judgement.missingChecks).toEqual([missingName]);
    }
  });

  it('each required check queued or in_progress -> not passed', () => {
    for (const status of ['queued', 'in_progress']) {
      for (const runningName of REQUIRED_CI_CHECKS) {
        const runs = allGreenRuns().map(run =>
          run.name === runningName ? ghRun({ ...run, status, conclusion: null }) : run,
        );
        const judgement = judgeCheckRuns(runs);
        expect(judgement.passed).toBe(false);
        expect(judgement.notPassedChecks).toEqual([runningName]);
      }
    }
  });

  it('each required check failed/cancelled/timed_out/skipped/neutral -> not passed', () => {
    for (const conclusion of ['failure', 'cancelled', 'timed_out', 'skipped', 'neutral']) {
      for (const badName of REQUIRED_CI_CHECKS) {
        const runs = allGreenRuns().map(run =>
          run.name === badName ? ghRun({ ...run, conclusion }) : run,
        );
        const judgement = judgeCheckRuns(runs);
        expect(judgement.passed).toBe(false);
        expect(judgement.notPassedChecks).toEqual([badName]);
      }
    }
  });

  it('duplicate check names with one red trigger -> not passed', () => {
    // push trigger green, pull_request trigger red for test-typescript
    const runs = [
      ...allGreenRuns(),
      ghRun({ name: 'test-typescript', id: 2000, check_suite: { id: 200 }, conclusion: 'failure' }),
    ];
    const judgement = judgeCheckRuns(runs);
    expect(judgement.passed).toBe(false);
    expect(judgement.notPassedChecks).toEqual(['test-typescript']);
  });

  it('superseded re-run in the same check_suite: earlier failed, latest succeeded -> passed', () => {
    const runs = [
      ...allGreenRuns(),
      ghRun({ name: 'test-rust', id: 3000, check_suite: { id: 100 }, conclusion: 'failure', completed_at: '2026-12-10T00:01:00Z' }),
      ghRun({ name: 'test-rust', id: 3001, check_suite: { id: 100 }, conclusion: 'success', completed_at: '2026-12-10T00:09:00Z' }),
    ];
    const judgement = judgeCheckRuns(runs);
    expect(judgement.passed).toBe(true);
  });

  it('two runs sharing a name without check_suite.id are distinct triggers (red blocks)', () => {
    const runs = [
      ...allGreenRuns(),
      ghRun({ name: 'test-python', id: 4000, check_suite: null, conclusion: 'success' }),
      ghRun({ name: 'test-python', id: 4001, check_suite: null, conclusion: 'failure' }),
    ];
    const judgement = judgeCheckRuns(runs);
    expect(judgement.passed).toBe(false);
    expect(judgement.notPassedChecks).toEqual(['test-python']);
  });

  it('non-github-actions app check runs are ignored', () => {
    const runs = [
      ...allGreenRuns(),
      ghRun({ name: 'test-rust', id: 5000, app: { slug: 'dependabot' }, conclusion: 'failure' }),
    ];
    // dependabot run must not block; but also its own presence does not satisfy anything
    const judgement = judgeCheckRuns(runs);
    expect(judgement.passed).toBe(true);

    const foreignOnly = REQUIRED_CI_CHECKS.map(name =>
      ghRun({ name, id: 6000, app: { slug: 'circleci' } }),
    );
    expect(judgeCheckRuns(foreignOnly).passed).toBe(false);
    expect(judgeCheckRuns(foreignOnly).missingChecks).toEqual([...REQUIRED_CI_CHECKS]);
  });

  it('reads ALL pages of check runs via Link rel="next"', async () => {
    const pageOne = allGreenRuns().slice(0, 3);
    const pageTwo = allGreenRuns().slice(3);
    const calls: string[] = [];
    const fetchFn = mockFetch((url: string) => {
      calls.push(url);
      if (url.includes('/page2')) {
        return Promise.resolve(jsonResponse({ check_runs: pageTwo }));
      }
      return Promise.resolve(
        jsonResponse({ check_runs: pageOne }, { headers: { link: '<https://api.github.com/page2>; rel="next"' } }),
      );
    });

    const runs = await fetchAllCheckRuns('https://api.github.com/check-runs?per_page=100', {}, fetchFn);
    expect(calls).toHaveLength(2);
    expect(runs).toHaveLength(6);
    expect(judgeCheckRuns(runs).passed).toBe(true);
  });

  it('checks green on an older SHA only do not satisfy the current head SHA', async () => {
    const oldSha = '0000oldsha';
    let headCalls = 0;
    const fetchFn = mockFetch((url: string) => {
      if (url.includes(oldSha)) {
        return Promise.resolve(jsonResponse({ check_runs: allGreenRuns() }));
      }
      headCalls += 1;
      // First head poll sees nothing; later polls still see nothing.
      return Promise.resolve(jsonResponse({ check_runs: [] }));
    });

    const outcome = await waitForCiChecks({
      repo: 'iker592/factory',
      headSha: HEAD_SHA,
      token: 'ghp_test',
      fetchFn,
      now: (): number => (headCalls > 1 ? 2000 : 0),
      sleep: (): Promise<void> => Promise.resolve(),
      timeoutMs: 1000,
      pollIntervalMs: 500,
    });
    expect(outcome.passed).toBe(false);
    expect(outcome.headSha).toBe(HEAD_SHA);
    if (!outcome.passed) {
      // Either clear not-passed reason is acceptable; never passed.
      expect(['ci_timeout', 'ci_failed']).toContain(outcome.stoppedReason);
      expect(outcome.missingChecks).toEqual([...REQUIRED_CI_CHECKS]);
    }
  });

  it('wait-limit expiry produces a clear not-passed ci_timeout result', async () => {
    let calls = 0;
    const fetchFn = ((): Promise<Response> => {
      calls += 1;
      return Promise.resolve(jsonResponse({ check_runs: [] }));
    });
    const outcome = await waitForCiChecks({
      repo: 'iker592/factory',
      headSha: HEAD_SHA,
      token: 'ghp_test',
      fetchFn,
      now: (): number => calls * 60_000,
      sleep: (): Promise<void> => Promise.resolve(),
      timeoutMs: 1000,
      pollIntervalMs: 500,
    });
    expect(outcome.passed).toBe(false);
    if (!outcome.passed) {
      expect(outcome.stoppedReason).toBe('ci_timeout');
    }
  });

  it('code-review red with all six required checks green -> passes and surfaces findings', async () => {
    const reviewBody = 'Claude code-review found a potential bug in verify-gate.ts.';
    const fetchFn = mockFetch((url: string) => {
      if (url.includes('/check-runs')) {
        return Promise.resolve(
          jsonResponse({
            check_runs: [...allGreenRuns(), ghRun({ name: 'code-review', id: 7000, conclusion: 'failure' })],
          }),
        );
      }
      if (url.includes('/issues/88/comments')) {
        return Promise.resolve(
          jsonResponse([{ body: reviewBody, user: { login: 'claude[bot]' }, commit_id: HEAD_SHA }]),
        );
      }
      return Promise.resolve(jsonResponse([]));
    });

    const outcome = await waitForCiChecks({
      repo: 'iker592/factory',
      headSha: HEAD_SHA,
      prNumber: 88,
      token: 'ghp_test',
      fetchFn,
      now: (): number => 0,
      sleep: (): Promise<void> => Promise.resolve(),
      timeoutMs: 1000,
      pollIntervalMs: 500,
    });
    expect(outcome.passed).toBe(true);
    if (outcome.passed) {
      expect(outcome.codeReview.conclusion).toBe('failure');
      expect(outcome.codeReview.reviewPosted).toBe(true);
      expect(outcome.codeReview.findings).toContain(reviewBody);
    }
  });

  it('code-review green with no review posted -> passes and notes no review was posted', async () => {
    const fetchFn = mockFetch((url: string) => {
      if (url.includes('/check-runs')) {
        return Promise.resolve(
          jsonResponse({
            check_runs: [...allGreenRuns(), ghRun({ name: 'code-review', id: 7100, conclusion: 'success' })],
          }),
        );
      }
      return Promise.resolve(jsonResponse([]));
    });

    const outcome = await waitForCiChecks({
      repo: 'iker592/factory',
      headSha: HEAD_SHA,
      prNumber: 89,
      token: 'ghp_test',
      fetchFn,
      now: (): number => 0,
      sleep: (): Promise<void> => Promise.resolve(),
      timeoutMs: 1000,
      pollIntervalMs: 500,
    });
    expect(outcome.passed).toBe(true);
    if (outcome.passed) {
      expect(outcome.codeReview).toMatchObject({
        status: 'completed',
        conclusion: 'success',
        reviewPosted: false,
        findings: [],
        note: 'no review was posted',
      });
    }
  });

  it('collectCodeReviewFindings reads PR review + issue comments', async () => {
    const fetchFn = mockFetch((url: string) => {
      if (url.includes('/pulls/90/comments')) {
        return Promise.resolve(jsonResponse([{ body: 'PR review finding', user: { login: 'claude' } }]));
      }
      return Promise.resolve(jsonResponse([{ body: 'issue comment', user: { login: 'someone-else' } }]));
    });
    const findings = await collectCodeReviewFindings('iker592/factory', 90, HEAD_SHA, {}, fetchFn);
    expect(findings).toEqual(['PR review finding']);
  });

  it('resolvePullRequestHeadSha returns the exact head SHA', async () => {
    const fetchFn = mockFetch(() => Promise.resolve(jsonResponse({ head: { sha: 'deadbeef' } })));
    const sha = await resolvePullRequestHeadSha('iker592/factory', 91, 'ghp_test', fetchFn);
    expect(sha).toBe('deadbeef');
  });

  it('isRunPassed requires completed + success', () => {
    expect(isRunPassed(ghRun({ name: 'x', status: 'completed', conclusion: 'success' }))).toBe(true);
    expect(isRunPassed(ghRun({ name: 'x', status: 'in_progress', conclusion: null }))).toBe(false);
    expect(isRunPassed(ghRun({ name: 'x', status: 'completed', conclusion: 'failure' }))).toBe(false);
  });

  it('groupGithubActionsChecks keeps only github-actions runs', () => {
    const grouped = groupGithubActionsChecks([
      ghRun({ name: 'test-rust', id: 1, app: { slug: 'github-actions' } }),
      ghRun({ name: 'test-rust', id: 2, app: { slug: 'other' } }),
    ]);
    expect(grouped.get('test-rust')?.triggers).toHaveLength(1);
  });
});

describe('repair loop with retry limit and spend cap', () => {
  function makeDag(): DagSpec {
    return {
      nodes: [
        { id: 'builder', role: 'builder', task: 'Build it', fileScope: ['.'], inputs: [], budget: { maxAttempts: 1, timeoutMs: 5000 } },
      ],
      edges: [],
      maxParallelism: 1,
      totalBudgetCap: 1,
    };
  }

  function failingLocal(failedCommand: string): () => Promise<LocalVerifyResult> {
    return (): Promise<LocalVerifyResult> =>
      Promise.resolve({
        passed: false,
        results: [],
        failures: [{ command: failedCommand, exitCode: 1, stdout: '', stderr: 'error output here' }],
      });
  }

  it('buildRepairTask feeds failing checks and error output to the builder', () => {
    const task = buildRepairTask('Base task', {
      attempt: 1,
      source: 'local_verification',
      failedChecks: ['mypy (training)'],
      errorOutput: 'boom',
    });
    expect(task).toContain('Base task');
    expect(task).toContain('mypy (training)');
    expect(task).toContain('boom');
    expect(task).toContain('Repair attempt 1');
  });

  it('applyRepairFeedback replaces only the builder task', () => {
    const dag: DagSpec = {
      nodes: [
        { id: 'builder', role: 'builder', task: 'orig', fileScope: ['.'], inputs: [], budget: { maxAttempts: 1, timeoutMs: 5000 } },
        { id: 'verifier', role: 'verifier', task: 'verify', fileScope: ['.'], inputs: ['builder'], budget: { maxAttempts: 1, timeoutMs: 5000 } },
      ],
      edges: [{ from: 'builder', to: 'verifier' }],
      maxParallelism: 1,
      totalBudgetCap: 2,
    };
    const repaired = applyRepairFeedback(dag, {
      attempt: 2,
      source: 'github_ci',
      failedChecks: ['test-rust'],
      errorOutput: 'clippy failed',
    });
    expect(repaired.nodes[0]?.task).toContain('test-rust');
    expect(repaired.nodes[1]?.task).toBe('verify');
  });

  it('retries local verification failures up to maxRepairAttempts then finalizes failed (never passed)', async () => {
    let dagRuns = 0;
    const runtime = new OkRuntime();
    const runs = new MemoryRuns();
    const result = await runTicketDag('ticket-repair', {
      guard: new HfSpendGuard(new DocumentSpendLedger(new MemorySpendDb()), { capUsd: 50 }),
      nextCall: { model: QWEN, inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 },
      dag: makeDag(),
      roleRuntimes: new Map([['builder', runtime]]),
      repoPath: '/tmp/nonexistent-repo-for-tests',
      boardPath: '/tmp/nonexistent-board.jsonl',
      runStore: runs,
      maxRepairAttempts: 2,
      verifyLocal: failingLocal('mypy (training)'),
    });
    // Each attempt executes the DAG once; count via runtime calls.
    dagRuns = runtime.calls.length;
    expect(result.started).toBe(true);
    if (result.started) {
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.stoppedReason).toBe('ci_failed');
      }
    }
    expect(runs.runs.get('ticket-repair')?.status).toBe('failed');
    // initial run + 2 repair attempts = 3 DAG executions
    expect(dagRuns).toBe(3);
  });

  it('stops cleanly with budget_exceeded when hfSpend refuses a repair attempt', async () => {
    const ledger = new DocumentSpendLedger(new MemorySpendDb());
    const guard = new HfSpendGuard(ledger, { capUsd: 0.0000001 });
    const result = await runTicketDag('ticket-budget', {
      guard,
      nextCall: { model: QWEN, inputTokens: 1_000_000, outputTokens: 1_000_000, cachedInputTokens: 0 },
      dag: makeDag(),
      roleRuntimes: new Map([['builder', new OkRuntime()]]),
      repoPath: '/tmp/nonexistent-repo-for-tests',
      boardPath: '/tmp/nonexistent-board.jsonl',
      maxRepairAttempts: 2,
      verifyLocal: failingLocal('mypy (training)'),
    });
    expect(result.started).toBe(false);
    if (!result.started) {
      expect(result.reason).toBe('budget_exceeded');
    }
  });

  it('finalizes failed with ci_timeout when the CI gate times out (no repairs)', async () => {
    const runs = new MemoryRuns();
    const result = await runTicketDag('ticket-timeout', {
      guard: new HfSpendGuard(new DocumentSpendLedger(new MemorySpendDb()), { capUsd: 50 }),
      nextCall: { model: QWEN, inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 },
      dag: makeDag(),
      roleRuntimes: new Map([['builder', new OkRuntime()]]),
      repoPath: '/tmp/nonexistent-repo-for-tests',
      boardPath: '/tmp/nonexistent-board.jsonl',
      runStore: runs,
      maxRepairAttempts: 0,
      verifyLocal: (): Promise<LocalVerifyResult> =>
        Promise.resolve({ passed: true, results: [], failures: [] }),
      verifyCi: () =>
        Promise.resolve({
          passed: false,
          headSha: HEAD_SHA,
          stoppedReason: 'ci_timeout',
          missingChecks: [...REQUIRED_CI_CHECKS],
          notPassedChecks: [],
          codeReview: { status: 'missing', conclusion: null, reviewPosted: false, findings: [] },
        }),
    });
    expect(result.started).toBe(true);
    if (result.started) {
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.stoppedReason).toBe('ci_timeout');
      }
    }
    expect(runs.runs.get('ticket-timeout')?.status).toBe('failed');
  });

  it('records passed only when local verification AND the CI gate succeed', async () => {
    const runs = new MemoryRuns();
    const result = await runTicketDag('ticket-green', {
      guard: new HfSpendGuard(new DocumentSpendLedger(new MemorySpendDb()), { capUsd: 50 }),
      nextCall: { model: QWEN, inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 },
      dag: makeDag(),
      roleRuntimes: new Map([['builder', new OkRuntime()]]),
      repoPath: '/tmp/nonexistent-repo-for-tests',
      boardPath: '/tmp/nonexistent-board.jsonl',
      runStore: runs,
      verifyLocal: (): Promise<LocalVerifyResult> =>
        Promise.resolve({ passed: true, results: [], failures: [] }),
      verifyCi: () =>
        Promise.resolve({
          passed: true,
          headSha: HEAD_SHA,
          codeReview: { status: 'completed', conclusion: 'success', reviewPosted: false, findings: [], note: 'no review was posted' },
        }),
    });
    expect(result).toEqual({ started: true, ticketId: 'ticket-green', success: true });
    expect(runs.runs.get('ticket-green')?.status).toBe('passed');
  });
});
