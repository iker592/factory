/**
 * Child process used by tests/runner-liveness.test.ts (Req 1).
 *
 * Runs the REAL `GkeBotyRunner` + `DagExecutor` path against a fake Kubernetes
 * API whose pod settles after ~1.5s. Nothing else in this process holds a ref'd
 * handle: the ONLY thing keeping the event loop alive while the DAG waits is
 * the runner's poll sleep timer (and the executor's node timeout timer). If
 * either is `.unref()`'d the process exits early with no result.
 *
 * argv[2] = 'pass' | 'fail'  -> the fake pod's terminal state.
 */
import { promises as fs } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { DagExecutor } from '../../packages/sdk/src/dag-executor.js';
import { GkeBotyRunner, GkeBotyRuntime } from '../../packages/sdk/src/gke-boty-runner.js';
import type { DagSpec } from '../../packages/sdk/src/dag-types.js';

const mode = process.argv[2] === 'fail' ? 'fail' : 'pass';
const SETTLE_AFTER_MS = 1_500;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function textResponse(body: string, status = 200): Response {
  return new Response(body, { status });
}

function kernelLogs(): string {
  return [
    JSON.stringify({ type: 'token_delta', turn: 1, delta: 'settled output' }),
    JSON.stringify({
      type: 'meter',
      turn: 1,
      context_tokens: 100,
      context_window: 131072,
      input_tokens: 100,
      cached_tokens: 0,
      output_tokens: 20,
      cost_usd: 0.0001,
      elapsed_s: 1.5,
      line: 'turn 1',
    }),
    JSON.stringify({
      type: 'done',
      stop_reason: 'completed',
      turns: 1,
      total_cost_usd: 0.0001,
      result_path: '/sessions/run/result.md',
    }),
  ].join('\n');
}

async function main(): Promise<void> {
  const startedAt = Date.now();
  const fetchFn = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? 'GET';
    if (method === 'POST' && url.endsWith('/apis/batch/v1/namespaces/boty/jobs')) {
      return Promise.resolve(jsonResponse({ status: { active: 1 } }, 201));
    }
    if (method === 'GET' && url.includes('/apis/batch/v1/namespaces/boty/jobs/')) {
      if (Date.now() - startedAt < SETTLE_AFTER_MS) {
        return Promise.resolve(jsonResponse({ status: { active: 1 } }));
      }
      return Promise.resolve(
        jsonResponse(mode === 'pass' ? { status: { succeeded: 1 } } : { status: { failed: 1 } }),
      );
    }
    if (method === 'GET' && url.includes('/pods?labelSelector=')) {
      return Promise.resolve(
        jsonResponse({
          items: [
            {
              metadata: { name: 'boty-pod-1' },
              status: {
                containerStatuses: [
                  {
                    name: 'boty-kernel',
                    state: {
                      terminated: {
                        exitCode: mode === 'pass' ? 0 : 1,
                        reason: mode === 'pass' ? 'Completed' : 'Error',
                      },
                    },
                  },
                ],
              },
            },
          ],
        }),
      );
    }
    if (method === 'GET' && url.includes('/pods/boty-pod-1/log')) {
      return Promise.resolve(textResponse(kernelLogs()));
    }
    return Promise.resolve(textResponse('not found', 404));
  };

  const runner = new GkeBotyRunner({
    clusterEndpoint: 'https://gke.test.local',
    namespace: 'boty',
    pollIntervalMs: 100,
    fetchFn,
    getAccessToken: (): Promise<string> => Promise.resolve('fake-token'),
  });

  const runtime = new GkeBotyRuntime({
    runner,
    ticketId: 'liveness-1',
    role: 'builder',
    model: 'deepseek-ai/DeepSeek-V4.1-Flash-1214',
    timeoutMs: 30_000,
  });

  const dir = await fs.mkdtemp(join(tmpdir(), 'runner-liveness-'));
  const dag: DagSpec = {
    nodes: [
      {
        id: 'b1',
        role: 'builder',
        task: 'do the work',
        fileScope: ['a.ts'],
        inputs: [],
        budget: { maxAttempts: 1, timeoutMs: 30_000 },
      },
    ],
    edges: [],
    maxParallelism: 1,
    totalBudgetCap: 1,
  };

  const execution = await new DagExecutor({
    repoPath: dir,
    boardPath: join(dir, 'board.jsonl'),
    roleRuntimes: new Map([['builder', runtime]]),
    runId: 'liveness-1',
  }).execute(dag);

  const node = execution.nodeExecutions.get('b1');
  console.log(
    JSON.stringify({
      type: 'child_settled',
      success: execution.success,
      nodeStatus: node?.status,
      output: node?.output,
      elapsedMs: Date.now() - startedAt,
    }),
  );
  await fs.rm(dir, { recursive: true, force: true });
  process.exitCode = execution.success ? 0 : 1;
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exitCode = 1;
});
