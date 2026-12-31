import { describe, expect, it } from 'vitest';
import path from 'path';
import { promises as fs } from 'fs';
import os from 'os';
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
  runCiCommand,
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
import { HfSpendGuard, utcMonthId } from '../packages/sdk/src/hf-spend.js';
import {
  DocumentSpendLedger,
  MemorySpendDb,
  spendMonthPath,
} from '../packages/sdk/src/spend-ledger.js';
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
  readonly prompts: string[] = [];

  getName(): string {
    return 'fake';
  }

  getModel(): string {
    return QWEN;
  }

  complete(request: CompletionRequest): Promise<CompletionResponse> {
    this.calls.push('complete');
    const last = request.messages.at(-1);
    if (last !== undefined && typeof last.content === 'string') {
      this.prompts.push(last.content);
    }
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

  it('a finished red check stops immediately with ci_failed (no deadline wait)', async () => {
    // All six required checks are present and COMPLETED, but test-python is
    // red. That is a definitive CI failure, not a wait-limit expiry: the gate
    // must stop on the first poll with ci_failed so the repair loop can feed
    // it back, without waiting for the deadline.
    const failingRuns = REQUIRED_CI_CHECKS.map((name, index) =>
      ghRun({ name, id: 1000 + index, conclusion: name === 'test-python' ? 'failure' : 'success' }),
    );
    let calls = 0;
    const fetchFn = mockFetch((url: string) => {
      if (url.includes('/check-runs')) {
        calls += 1;
        return Promise.resolve(jsonResponse({ check_runs: failingRuns }));
      }
      return Promise.resolve(jsonResponse([]));
    });
    const outcome = await waitForCiChecks({
      repo: 'iker592/factory',
      headSha: HEAD_SHA,
      token: 'ghp_test',
      fetchFn,
      now: (): number => 0,
      sleep: (): Promise<void> => Promise.resolve(),
      timeoutMs: 1_000_000,
      pollIntervalMs: 500,
    });
    expect(outcome.passed).toBe(false);
    if (!outcome.passed) {
      expect(outcome.stoppedReason).toBe('ci_failed');
      expect(outcome.missingChecks).toEqual([]);
      expect(outcome.notPassedChecks).toEqual(['test-python']);
    }
    // Stopped on the first poll: the deadline was never approached.
    expect(calls).toBe(1);
  });

  it('queued checks then green -> passes (keeps polling while queued)', async () => {
    // Regression for commit 2d82208: queued/in_progress checks used to be
    // judged as ci_failed on the first poll. They must keep the gate polling.
    let calls = 0;
    const fetchFn = mockFetch((url: string) => {
      if (url.includes('/check-runs')) {
        calls += 1;
        if (calls === 1) {
          // First poll: every required check is queued.
          const queued = REQUIRED_CI_CHECKS.map((name, index) =>
            ghRun({ name, id: 1000 + index, status: 'queued', conclusion: null }),
          );
          return Promise.resolve(jsonResponse({ check_runs: queued }));
        }
        // Later polls: all green.
        return Promise.resolve(jsonResponse({ check_runs: allGreenRuns() }));
      }
      return Promise.resolve(jsonResponse([]));
    });
    const outcome = await waitForCiChecks({
      repo: 'iker592/factory',
      headSha: HEAD_SHA,
      token: 'ghp_test',
      fetchFn,
      now: (): number => 0,
      sleep: (): Promise<void> => Promise.resolve(),
      timeoutMs: 1_000_000,
      pollIntervalMs: 500,
    });
    expect(outcome.passed).toBe(true);
    expect(calls).toBeGreaterThan(1);
  });

  it('in progress then red -> ci_failed once everything has finished', async () => {
    let calls = 0;
    const failingRuns = REQUIRED_CI_CHECKS.map((name, index) =>
      ghRun({ name, id: 1000 + index, conclusion: name === 'test-python' ? 'failure' : 'success' }),
    );
    const fetchFn = mockFetch((url: string) => {
      if (url.includes('/check-runs')) {
        calls += 1;
        if (calls === 1) {
          // First poll: everything still in progress.
          const running = REQUIRED_CI_CHECKS.map((name, index) =>
            ghRun({ name, id: 1000 + index, status: 'in_progress', conclusion: null }),
          );
          return Promise.resolve(jsonResponse({ check_runs: running }));
        }
        // Second poll: all completed, test-python red.
        return Promise.resolve(jsonResponse({ check_runs: failingRuns }));
      }
      return Promise.resolve(jsonResponse([]));
    });
    const outcome = await waitForCiChecks({
      repo: 'iker592/factory',
      headSha: HEAD_SHA,
      token: 'ghp_test',
      fetchFn,
      now: (): number => 0,
      sleep: (): Promise<void> => Promise.resolve(),
      timeoutMs: 1_000_000,
      pollIntervalMs: 500,
    });
    expect(outcome.passed).toBe(false);
    if (!outcome.passed) {
      expect(outcome.stoppedReason).toBe('ci_failed');
      expect(outcome.missingChecks).toEqual([]);
      expect(outcome.notPassedChecks).toEqual(['test-python']);
    }
    expect(calls).toBe(2);
  });

  it('a check that never appears times out and is not passed', async () => {
    // Five checks green, check-imports never shows up. Missing checks are
    // pending forever, so the wait limit must expire with ci_timeout.
    const fiveGreen = REQUIRED_CI_CHECKS.filter(name => name !== 'check-imports').map((name, index) =>
      ghRun({ name, id: 1000 + index }),
    );
    let calls = 0;
    const fetchFn = mockFetch((url: string) => {
      if (url.includes('/check-runs')) {
        calls += 1;
        return Promise.resolve(jsonResponse({ check_runs: fiveGreen }));
      }
      return Promise.resolve(jsonResponse([]));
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
      expect(outcome.missingChecks).toEqual(['check-imports']);
    }
    expect(calls).toBeGreaterThan(1);
  });

  it('some checks done with one still running keeps polling instead of failing early', async () => {
    // Five checks completed green, build-docker still in_progress. The gate
    // must NOT stop with ci_failed on the first poll; it keeps polling until
    // the deadline and reports ci_timeout.
    let calls = 0;
    const fetchFn = mockFetch((url: string) => {
      if (url.includes('/check-runs')) {
        calls += 1;
        const runs = REQUIRED_CI_CHECKS.map((name, index) =>
          name === 'build-docker'
            ? ghRun({ name, id: 1000 + index, status: 'in_progress', conclusion: null })
            : ghRun({ name, id: 1000 + index }),
        );
        return Promise.resolve(jsonResponse({ check_runs: runs }));
      }
      return Promise.resolve(jsonResponse([]));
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
      expect(outcome.missingChecks).toEqual([]);
      expect(outcome.notPassedChecks).toEqual(['build-docker']);
    }
    // Kept polling rather than failing early on the first poll.
    expect(calls).toBeGreaterThan(1);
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

  it('refuses the repair attempt with budget_exceeded AFTER the DAG ran and verification failed (never passed)', async () => {
    // The initial DAG run completes fully (builder runs once), local
    // verification FAILS, and only THEN the repair attempt is refused by
    // HfSpendGuard because month-to-date + estimate would pass the cap.
    const db = new MemorySpendDb();
    const ledger = new DocumentSpendLedger(db);
    const month = utcMonthId(new Date());
    // Pre-load the month total so the repair decision (decide()) sees a cap
    // breach while admission still fits under the cap.
    await db.transaction(tx => {
      tx.set(spendMonthPath(month), { totalUsd: 49, updatedAt: new Date().toISOString() });
      return Promise.resolve();
    });
    const guard = new HfSpendGuard(ledger, { capUsd: 50 });
    const runtime = new OkRuntime();
    const runs = new MemoryRuns();
    let verifierCalls = 0;
    const result = await runTicketDag('ticket-budget-repair', {
      guard,
      nextCall: { model: QWEN, inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 },
      dag: makeDag(),
      roleRuntimes: new Map([['builder', runtime]]),
      repoPath: '/tmp/nonexistent-repo-for-tests',
      boardPath: '/tmp/nonexistent-board.jsonl',
      runStore: runs,
      maxRepairAttempts: 2,
      verifyLocal: async (): Promise<LocalVerifyResult> => {
        verifierCalls += 1;
        // The initial DAG run has completed and local verification just
        // failed: push month-to-date to the cap so the repair decision
        // (guard.decide) is refused with budget_exceeded BEFORE any re-run.
        await db.transaction(tx => {
          tx.set(spendMonthPath(month), { totalUsd: 50, updatedAt: new Date().toISOString() });
          return Promise.resolve();
        });
        return Promise.resolve({
          passed: false,
          results: [],
          failures: [{ command: 'mypy (training)', exitCode: 1, stdout: '', stderr: 'error output here' }],
        });
      },
    });
    // Builder ran exactly once: the repair was blocked BEFORE any re-run.
    expect(runtime.calls.length).toBe(1);
    // Verifier ran once and failed; no repair feedback loop iteration happened.
    expect(verifierCalls).toBe(1);
    expect(result.started).toBe(true);
    if (result.started) {
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.stoppedReason).toBe('budget_exceeded');
      }
    }
    // runStore NEVER saw 'passed': final status is 'failed'.
    expect(runs.runs.get('ticket-budget-repair')?.status).toBe('failed');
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

describe('local CI command semantics (negated greps, missing tools, stdout+stderr)', () => {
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
  it('check-no-vercel / check-imports negated grep exits 0 on clean code and non-zero on a forbidden import', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ci-grep-'));
    try {
      // Clean code: no forbidden imports anywhere -> every grep check exits 0.
      // The workflow greps search packages/ apps/ docker/, so all three must
      // exist in the temp repo (a missing directory makes grep exit 2).
      await fs.mkdir(path.join(repoDir, 'packages', 'app'), { recursive: true });
      await fs.mkdir(path.join(repoDir, 'apps'), { recursive: true });
      await fs.mkdir(path.join(repoDir, 'docker'), { recursive: true });
      await fs.writeFile(
        path.join(repoDir, 'packages', 'app', 'index.ts'),
        "import { z } from 'zod';\nexport const ok = z.string();\n",
      );
      const cleanCommands = ciCommands().filter(command =>
        command.name.includes('check-no-vercel') || command.name.includes('check-imports'),
      );
      expect(cleanCommands.length).toBeGreaterThan(0);
      for (const command of cleanCommands) {
        const result = await runCiCommand(command, repoDir);
        expect(result.exitCode, `${command.name} must exit 0 on clean code`).toBe(0);
      }

      // Forbidden import present -> the negated grep MUST exit non-zero.
      const scopeChar = String.fromCharCode(64); // '@'
      const forbidden = `import { x } from '${scopeChar}vercel/x';\n`;
      await fs.writeFile(path.join(repoDir, 'packages', 'app', 'bad.ts'), forbidden);
      let sawFailure = false;
      for (const command of cleanCommands) {
        const result = await runCiCommand(command, repoDir);
        if (result.exitCode !== 0) sawFailure = true;
      }
      expect(sawFailure).toBe(true);
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('a missing tool (ENOENT / exit 127) counts as passed: false, never skipped', async () => {
    const result = await runCiCommand({ name: 'definitely-missing-tool', argv: ['definitely-missing-tool-xyz', '--version'] }, '/tmp');
    expect(result.exitCode).toBe(127);
    expect(result.stderr).toContain('missing tool');

    const verification = await runLocalVerification({
      repoPath: '/tmp',
      run: cmd =>
        Promise.resolve({
          command: cmd.name,
          exitCode: cmd.argv[0] === 'pytest' ? 127 : 0,
          stdout: '',
          stderr: cmd.argv[0] === 'pytest' ? 'pytest: command not found' : '',
        }),
    });
    expect(verification.passed).toBe(false);
    expect(verification.failures.map(failure => failure.command)).toEqual(['pytest (training)']);
  });

  it('mypy-style failures keep BOTH stdout and stderr in the repair feedback', async () => {
    const runtime = new OkRuntime();
    const stdoutText = 'src/training/model.py:42: error: Incompatible types in assignment';
    const stderrText = 'Found 1 error (with exit status 1).';
    await runTicketDag('ticket-stdout-feedback', {
      guard: new HfSpendGuard(new DocumentSpendLedger(new MemorySpendDb()), { capUsd: 50 }),
      nextCall: { model: QWEN, inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 },
      dag: makeDag(),
      roleRuntimes: new Map([['builder', runtime]]),
      repoPath: '/tmp/nonexistent-repo-for-tests',
      boardPath: '/tmp/nonexistent-board.jsonl',
      maxRepairAttempts: 1,
      verifyLocal: (): Promise<LocalVerifyResult> =>
        Promise.resolve({
          passed: false,
          results: [],
          failures: [{ command: 'mypy (training)', exitCode: 1, stdout: stdoutText, stderr: stderrText }],
        }),
    });
    // The builder ran twice: initial attempt + one repair with feedback.
    expect(runtime.calls.length).toBe(2);
    // Both streams must reach the builder's repair prompt.
    const repairPrompt = runtime.prompts.at(-1) ?? '';
    expect(repairPrompt).toContain(stdoutText);
    expect(repairPrompt).toContain(stderrText);
  });
});
