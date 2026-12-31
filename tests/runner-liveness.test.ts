/**
 * Regression tests for the runner-liveness work (branch boty/runner-liveness).
 *
 * Req 1 — a runner must never exit while a DAG node is still in flight:
 *   - Test A spawns a REAL Node child process that runs the real
 *     `GkeBotyRunner` + `DagExecutor` path against a fake Kubernetes API whose
 *     pod settles after ~1.5s, with NO other ref'd handle in the process. If any
 *     timer on that path is `.unref()`'d the child exits early with no result.
 *   - Test B statically forbids `.unref(` anywhere in `packages/sdk/src` and
 *     `packages/cli/src` outside an explicit (currently empty) allowlist.
 *
 * Req 2 — `run-ticket` must always report what happened and never leave a run
 * `running`: single-line result JSON, non-zero exit on missing result JSON /
 * unsettled DAG nodes / error, Firestore run marked `failed` with a reason and
 * `finishedAt`, and a startup sweep that fails stale `running` runs.
 *
 * Req 3 — `reconcileUnknownReservations` must also handle a PLAIN `reserved`
 * row (the exact production shape of run 4476a024-...) under the same guards.
 */
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { HfSpendGuard } from '../packages/sdk/src/hf-spend.js';
import {
  DocumentSpendLedger,
  MIN_RECONCILE_AGE_MS,
  MemorySpendDb,
  spendCallPath,
  spendMonthPath,
} from '../packages/sdk/src/spend-ledger.js';
import { runTicketDag } from '../packages/sdk/src/ticket-runner.js';
import type { TicketDagDeps } from '../packages/sdk/src/ticket-runner.js';
import type { RunStore, RunSummaryDoc } from '../packages/sdk/src/storage-gcp.js';
import type {
  CompletionRequest,
  CompletionResponse,
  Runtime,
  StreamEvent,
} from '../packages/sdk/src/runtime.js';
import {
  RUN_MAX_LIFETIME_MS,
  resultSummary,
  shouldExitNonZero,
  sweepStaleRunningRuns,
} from '../packages/cli/src/run-ticket.js';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const QWEN = 'Qwen/Qwen4-35B-A3B';
const DECEMBER = new Date('2026-12-10T12:00:00.000Z');
/** The run that stayed `running` forever in production (proof #1). */
const STUCK_RUN_ID = '4476a024-7dd2-81c1-837f-e9344a72dc15';

class MemoryRuns implements RunStore {
  readonly runs = new Map<string, RunSummaryDoc>();
  upsertRun(runId: string, data: Partial<RunSummaryDoc>): Promise<void> {
    this.runs.set(runId, { ...this.runs.get(runId), ...data } as RunSummaryDoc);
    return Promise.resolve();
  }
  listRunningRuns(): Promise<Array<{ runId: string; doc: Partial<RunSummaryDoc> }>> {
    return Promise.resolve(
      [...this.runs.entries()]
        .filter(([, doc]) => doc.status === 'running')
        .map(([runId, doc]) => ({ runId, doc })),
    );
  }
}

class OkRuntime implements Runtime {
  getName(): string {
    return 'fake';
  }
  getModel(): string {
    return QWEN;
  }
  complete(_request: CompletionRequest): Promise<CompletionResponse> {
    return Promise.resolve({
      content: 'success',
      usage: { promptTokens: 10, completionTokens: 5, cachedTokens: 0, totalTokens: 15 },
    });
  }
  streamComplete(
    request: CompletionRequest,
    _onEvent: (event: StreamEvent) => void,
  ): Promise<CompletionResponse> {
    return this.complete(request);
  }
}

function guardFor(db: MemorySpendDb, now: Date = DECEMBER): HfSpendGuard {
  return new HfSpendGuard(new DocumentSpendLedger(db), { capUsd: 50, now: (): Date => now });
}

async function tempDir(prefix: string): Promise<string> {
  const dir = join(tmpdir(), `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

// ---------------------------------------------------------------------------
// Req 1 — Test A: a real child process must stay alive until the DAG settles
// ---------------------------------------------------------------------------

interface ChildOutcome {
  code: number | null;
  stdout: string;
  stderr: string;
  elapsedMs: number;
}

/**
 * Run `tests/helpers/runner-liveness-child.ts` in a REAL Node process.
 *
 * `vite-node` (already a transitive dependency of vitest) executes the
 * TypeScript sources directly, so this works on a fresh checkout with no
 * `npm run build` and no `dist/` present.
 */
function runLivenessChild(mode: 'pass' | 'fail'): Promise<ChildOutcome> {
  const viteNode = join(REPO_ROOT, 'node_modules', 'vite-node', 'vite-node.mjs');
  const childScript = join(REPO_ROOT, 'tests', 'helpers', 'runner-liveness-child.ts');
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [viteNode, childScript, mode], {
      cwd: REPO_ROOT,
      env: { ...process.env, NODE_OPTIONS: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf-8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf-8');
    });
    child.on('error', reject);
    child.on('close', (code: number | null) => {
      resolve({ code, stdout, stderr, elapsedMs: Date.now() - startedAt });
    });
  });
}

describe('Req 1 — runner liveness (real child process)', () => {
  it('stays alive until the DAG settles and exits 0 on success', async () => {
    expect(existsSync(join(REPO_ROOT, 'node_modules', 'vite-node', 'vite-node.mjs'))).toBe(true);

    const outcome = await runLivenessChild('pass');

    // The pod settles after ~1.5s. An unref'd poll/timeout timer lets the
    // process exit immediately with no output, so both the elapsed time and
    // the settled result prove the event loop was held open by the runner.
    expect(outcome.elapsedMs).toBeGreaterThanOrEqual(1_200);
    expect(outcome.stdout).toContain('"type":"child_settled"');
    expect(outcome.stdout).toContain('"success":true');
    expect(outcome.stdout).toContain('"nodeStatus":"success"');
    expect(outcome.stdout).toContain('settled output');
    expect(outcome.code).toBe(0);
  }, 60_000);

  it('stays alive until the DAG settles and exits non-zero on failure', async () => {
    const outcome = await runLivenessChild('fail');

    expect(outcome.elapsedMs).toBeGreaterThanOrEqual(1_200);
    expect(outcome.stdout).toContain('"type":"child_settled"');
    expect(outcome.stdout).toContain('"success":false');
    expect(outcome.stdout).toContain('"nodeStatus":"failed"');
    expect(outcome.code).not.toBe(0);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// Req 1 — Test B: no `.unref(` anywhere in the runner/executor sources
// ---------------------------------------------------------------------------

/**
 * Explicit allowlist of `.unref(` call sites. EMPTY on purpose: every timer on
 * the runner/executor path must be cleared on completion/rejection/abort
 * instead of being unref'd, because an unref'd timer lets the process exit
 * while a DAG node is still in flight (the early-exit regression).
 *
 * Each entry would be `{ file, snippet, justification }`; there are none.
 */
const ALLOWED_UNREF_CALLS: Array<{ file: string; snippet: string; justification: string }> = [];

async function listTsFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await listTsFiles(full)));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

describe('Req 1 — no .unref() on the runner/executor path', () => {
  it('finds no .unref( call outside the (empty) allowlist', async () => {
    const roots = [join(REPO_ROOT, 'packages', 'sdk', 'src'), join(REPO_ROOT, 'packages', 'cli', 'src')];
    const files: string[] = [];
    for (const root of roots) {
      files.push(...(await listTsFiles(root)));
    }
    expect(files.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const file of files) {
      const relative = file.slice(REPO_ROOT.length + 1);
      const lines = (await fs.readFile(file, 'utf-8')).split('\n');
      lines.forEach((line, index) => {
        if (!line.includes('.unref(')) return;
        const allowed = ALLOWED_UNREF_CALLS.some(
          entry => entry.file === relative && line.includes(entry.snippet),
        );
        if (!allowed) violations.push(`${relative}:${index + 1}: ${line.trim()}`);
      });
    }

    expect(violations).toEqual([]);
    expect(ALLOWED_UNREF_CALLS).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Req 2 — run-ticket always reports, always exits non-zero on failure
// ---------------------------------------------------------------------------

describe('Req 2 — run-ticket result JSON and exit code', () => {
  it('emits a single-line result JSON with ok:false when a DAG node is unsettled', async () => {
    const dir = await tempDir('unsettled');
    const runs = new MemoryRuns();
    try {
      // maxAttempts: 0 leaves the node `pending` forever: the DAG returns
      // without settling it, which must be reported as a failure.
      const result = await runTicketDag('ticket-unsettled', {
        guard: guardFor(new MemorySpendDb()),
        nextCall: { model: QWEN, inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 },
        dag: {
          nodes: [{
            id: 'b1',
            role: 'builder',
            task: 't',
            fileScope: ['a.ts'],
            inputs: [],
            budget: { maxAttempts: 0, timeoutMs: 5_000 },
          }],
          edges: [],
          maxParallelism: 1,
          totalBudgetCap: 1,
        },
        roleRuntimes: new Map([['builder', new OkRuntime()]]),
        repoPath: dir,
        boardPath: join(dir, 'board.jsonl'),
        runStore: runs,
      });

      expect(result.started).toBe(true);
      if (!result.started || result.success) {
        throw new Error(`expected a failed result, got ${JSON.stringify(result)}`);
      }
      expect(result.unsettledNodes).toEqual(['b1']);
      expect(shouldExitNonZero(result)).toBe(true);

      const summary = resultSummary(result);
      expect(summary['type']).toBe('run_ticket_result');
      expect(summary['ok']).toBe(false);
      expect(summary['unsettledNodes']).toEqual(['b1']);
      // Single line: the entrypoint greps for the JSON on one line.
      expect(JSON.stringify(summary)).not.toContain('\n');

      // The Firestore run is marked failed with a reason and finishedAt.
      const doc = runs.runs.get('ticket-unsettled');
      expect(doc?.status).toBe('failed');
      expect(doc?.failureReason).toContain('unsettled_dag_nodes');
      expect(doc?.failureReason).toContain('b1');
      expect(typeof doc?.finishedAt).toBe('string');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('marks the Firestore run failed with failureReason + finishedAt when runTicketDag throws', async () => {
    const dir = await tempDir('throws');
    const runs = new MemoryRuns();
    try {
      const deps: TicketDagDeps = {
        guard: guardFor(new MemorySpendDb()),
        nextCall: { model: QWEN, inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 },
        dag: {
          nodes: [{
            id: 'b1',
            role: 'builder',
            task: 't',
            fileScope: ['a.ts'],
            inputs: [],
            budget: { maxAttempts: 1, timeoutMs: 5_000 },
          }],
          edges: [],
          maxParallelism: 1,
          totalBudgetCap: 1,
        },
        roleRuntimes: new Map([['builder', new OkRuntime()]]),
        repoPath: dir,
        boardPath: join(dir, 'board.jsonl'),
        runStore: runs,
        // The local verifier throws: the runner dies mid-run, so the run must
        // NOT be left `running`.
        verifyLocal: (): Promise<never> => Promise.reject(new Error('verifier exploded')),
      };

      await expect(runTicketDag('ticket-throws', deps)).rejects.toThrow(/verifier exploded/);

      const doc = runs.runs.get('ticket-throws');
      expect(doc?.status).toBe('failed');
      expect(doc?.failureReason).toContain('runner_error');
      expect(doc?.failureReason).toContain('verifier exploded');
      expect(typeof doc?.finishedAt).toBe('string');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('exits non-zero when run-ticket produces no result JSON at all', async () => {
    // The entrypoint hardcodes `cd /app` (the container layout). Run a copy
    // with only that line pointed at a temp dir so the REAL result-JSON and
    // exit-code logic is exercised without needing /app.
    const dir = await tempDir('entrypoint');
    const appDir = join(dir, 'app');
    const binDir = join(dir, 'bin');
    await fs.mkdir(join(appDir, 'packages', 'cli', 'dist'), { recursive: true });
    await fs.mkdir(binDir, { recursive: true });
    try {
      const original = await fs.readFile(join(REPO_ROOT, 'docker', 'run-ticket-entrypoint.sh'), 'utf-8');
      expect(original).toContain('cd /app');
      const script = join(dir, 'run-ticket-entrypoint.sh');
      await fs.writeFile(script, original.replace('cd /app', `cd ${appDir}`), 'utf-8');

      const runWith = async (nodeBody: string): Promise<{ code: number | null; output: string }> => {
        const nodeStub = join(binDir, 'node');
        await fs.writeFile(nodeStub, `#!/bin/sh\n${nodeBody}\n`, 'utf-8');
        await fs.chmod(nodeStub, 0o755);
        return new Promise((resolve, reject) => {
          const child = spawn('bash', [script, 'ticket-1'], {
            env: { ...process.env, PATH: `${binDir}:${process.env['PATH'] ?? ''}` },
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let output = '';
          child.stdout.on('data', (chunk: Buffer) => {
            output += chunk.toString('utf-8');
          });
          child.stderr.on('data', (chunk: Buffer) => {
            output += chunk.toString('utf-8');
          });
          child.on('error', reject);
          child.on('close', (code: number | null) => resolve({ code, output }));
        });
      };

      // 1. No result JSON, node exits 0 -> the entrypoint must still fail.
      const silent = await runWith('exit 0');
      expect(silent.code).not.toBe(0);
      expect(silent.output).toContain('produced no result JSON');

      // 2. Result JSON + node exit 0 -> success.
      const ok = await runWith(
        `echo '{"type":"run_ticket_result","ticketId":"ticket-1","started":true,"ok":true,"success":true}'\nexit 0`,
      );
      expect(ok.code).toBe(0);
      expect(ok.output).toContain('Ticket complete: ticket-1');

      // 3. Result JSON but node exits non-zero -> the entrypoint propagates it.
      const failed = await runWith(
        `echo '{"type":"run_ticket_result","ticketId":"ticket-1","started":true,"ok":false,"success":false}'\nexit 3`,
      );
      expect(failed.code).toBe(3);
      expect(failed.output).toContain('Ticket failed: ticket-1');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('sweepStaleRunningRuns fails a stuck running run but leaves fresh and current runs alone', async () => {
    const runs = new MemoryRuns();
    const now = new Date('2026-12-31T22:00:00.000Z');
    const staleCreatedAt = new Date(now.getTime() - RUN_MAX_LIFETIME_MS - 60_000).toISOString();
    const freshCreatedAt = new Date(now.getTime() - 60_000).toISOString();

    await runs.upsertRun(STUCK_RUN_ID, {
      title: 'stuck',
      repo: 'iker592/factory',
      status: 'running',
      createdAt: staleCreatedAt,
      ticketId: STUCK_RUN_ID,
    });
    await runs.upsertRun('fresh-run', {
      title: 'fresh',
      repo: 'iker592/factory',
      status: 'running',
      createdAt: freshCreatedAt,
      ticketId: 'fresh-run',
    });
    await runs.upsertRun('current-run', {
      title: 'current',
      repo: 'iker592/factory',
      status: 'running',
      createdAt: staleCreatedAt,
      ticketId: 'current-run',
    });

    const swept = await sweepStaleRunningRuns(runs, { now, currentTicketId: 'current-run' });

    expect(swept.map(entry => entry.runId)).toEqual([STUCK_RUN_ID]);
    expect(swept[0]?.failureReason).toContain('stale_running_run');

    const stuck = runs.runs.get(STUCK_RUN_ID);
    expect(stuck?.status).toBe('failed');
    expect(stuck?.failureReason).toContain('stale_running_run');
    expect(stuck?.finishedAt).toBe(now.toISOString());

    // A fresh running run is untouched: its runner may still be alive.
    expect(runs.runs.get('fresh-run')?.status).toBe('running');
    expect(runs.runs.get('fresh-run')?.failureReason).toBeUndefined();
    // The ticket currently being started is never swept.
    expect(runs.runs.get('current-run')?.status).toBe('running');
    expect(runs.runs.get('current-run')?.failureReason).toBeUndefined();
  });

  it('sweepStaleRunningRuns honours an injected isExecutionGone check', async () => {
    const runs = new MemoryRuns();
    const now = new Date('2026-12-31T22:00:00.000Z');
    await runs.upsertRun(STUCK_RUN_ID, {
      title: 'stuck',
      repo: 'iker592/factory',
      status: 'running',
      // Fresh by age, but the injected check confirms the execution is gone.
      createdAt: new Date(now.getTime() - 1_000).toISOString(),
      ticketId: STUCK_RUN_ID,
    });

    const swept = await sweepStaleRunningRuns(runs, {
      now,
      isExecutionGone: (run): boolean => run.runId === STUCK_RUN_ID,
    });

    expect(swept.map(entry => entry.runId)).toEqual([STUCK_RUN_ID]);
    expect(runs.runs.get(STUCK_RUN_ID)?.status).toBe('failed');
    expect(runs.runs.get(STUCK_RUN_ID)?.failureReason).toContain('stale_running_run');
  });
});

// ---------------------------------------------------------------------------
// Req 3 — reconcile a PLAIN `reserved` row (exact production shape)
// ---------------------------------------------------------------------------

describe('Req 3 — reconcileUnknownReservations handles a plain reserved row', () => {
  /** The exact row shape found in production for run 4476a024-... */
  const productionRow = (): Record<string, unknown> => ({
    state: 'reserved',
    costUsd: 0,
    reservedUsd: 0.25,
    ts: '2026-12-31T21:46:45.740Z',
    model: 'deepseek-ai/DeepSeek-V4.1-Flash-1214',
    runId: STUCK_RUN_ID,
  });

  const CALL_ID = 'call-plain-reserved';

  function seed(db: MemorySpendDb, totalUsd = 0.25): void {
    db.docs.set(spendMonthPath('2026-12'), { totalUsd, updatedAt: '2026-12-31T21:46:45.740Z' });
    db.docs.set(spendCallPath('2026-12', CALL_ID), productionRow());
  }

  it('skips a plain reserved row younger than 20 minutes', async () => {
    const db = new MemorySpendDb();
    seed(db);
    // 10 minutes after the row's ts: still inside MIN_RECONCILE_AGE_MS.
    const now = new Date(Date.parse('2026-12-31T21:46:45.740Z') + 10 * 60 * 1000);
    const guard = guardFor(db, now);

    const result = await guard.reconcileUnknownReservations({
      month: '2026-12',
      isJobGone: (): boolean => true,
    });

    expect(result.skipped).toEqual([CALL_ID]);
    expect(result.released).toEqual([]);
    expect(result.settled).toEqual([]);
    expect(db.docs.get(spendMonthPath('2026-12'))?.['totalUsd']).toBeCloseTo(0.25, 8);
    expect(db.docs.get(spendCallPath('2026-12', CALL_ID))?.['state']).toBe('reserved');
  });

  it('skips a plain reserved row when isJobGone returns false', async () => {
    const db = new MemorySpendDb();
    seed(db);
    // 2 hours later: old enough, but the Job may still be alive.
    const now = new Date(Date.parse('2026-12-31T21:46:45.740Z') + 2 * 60 * 60 * 1000);
    const guard = guardFor(db, now);

    const result = await guard.reconcileUnknownReservations({
      month: '2026-12',
      isJobGone: (): boolean => false,
    });

    expect(result.skipped).toEqual([CALL_ID]);
    expect(result.released).toEqual([]);
    expect(db.docs.get(spendMonthPath('2026-12'))?.['totalUsd']).toBeCloseTo(0.25, 8);
    expect(db.docs.get(spendCallPath('2026-12', CALL_ID))?.['state']).toBe('reserved');
  });

  it('releases a plain reserved row older than 20 minutes once the Job is gone', async () => {
    const db = new MemorySpendDb();
    seed(db);
    const now = new Date(Date.parse('2026-12-31T21:46:45.740Z') + MIN_RECONCILE_AGE_MS + 60_000);
    const guard = guardFor(db, now);

    const result = await guard.reconcileUnknownReservations({
      month: '2026-12',
      isJobGone: (): boolean => true,
    });

    expect(result.released).toEqual([{ callId: CALL_ID, reservedUsd: 0.25 }]);
    expect(result.settled).toEqual([]);
    // The $0.25 hold is gone from the month total and the call doc is deleted.
    expect(db.docs.get(spendMonthPath('2026-12'))?.['totalUsd']).toBeCloseTo(0, 8);
    expect(db.docs.get(spendCallPath('2026-12', CALL_ID))).toBeUndefined();
  });

  it('settles a plain reserved row when resolveActualCostUsd returns a finite number', async () => {
    const db = new MemorySpendDb();
    seed(db);
    const now = new Date(Date.parse('2026-12-31T21:46:45.740Z') + MIN_RECONCILE_AGE_MS + 60_000);
    const guard = guardFor(db, now);

    const result = await guard.reconcileUnknownReservations({
      month: '2026-12',
      resolveCostUsd: (): number => 0.04,
      isJobGone: (): boolean => true,
    });

    expect(result.settled).toEqual([{ callId: CALL_ID, costUsd: 0.04, reservedUsd: 0.25 }]);
    expect(result.released).toEqual([]);
    const call = db.docs.get(spendCallPath('2026-12', CALL_ID));
    expect(call?.['state']).toBe('settled');
    expect(call?.['costUsd']).toBeCloseTo(0.04, 8);
    expect(call?.['reconciled']).toBe(true);
    // The month total moves by costUsd - reservedUsd, not by the full hold.
    expect(db.docs.get(spendMonthPath('2026-12'))?.['totalUsd']).toBeCloseTo(0.04, 8);
  });
});
