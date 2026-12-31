import { describe, expect, it, vi } from 'vitest';
import { promises as fs, existsSync } from 'fs';
import { createServer } from 'http';
import type { AddressInfo } from 'net';
import { spawn, spawnSync } from 'child_process';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomBytes } from 'crypto';
import { DagExecutor } from '../packages/sdk/src/dag-executor.js';
import type { DagSpec } from '../packages/sdk/src/dag-types.js';
import {
  GkeBotyRunner,
  GkeBotyRuntime,
  buildBotyJobManifest,
  resolveGkeBotyConfig,
} from '../packages/sdk/src/gke-boty-runner.js';
import { DEFAULT_POD_MAX_COST_USD, HfSpendGuard, priceModelCall } from '../packages/sdk/src/hf-spend.js';
import { HF_PRICES } from '../packages/sdk/src/hf-prices.js';
import {
  DocumentSpendLedger,
  MemorySpendDb,
  spendCallPath,
  spendMonthPath,
} from '../packages/sdk/src/spend-ledger.js';
import type { BoardEvent, EventSink } from '../packages/sdk/src/storage.js';
import type { Runtime } from '../packages/sdk/src/runtime.js';

const QWEN = 'Qwen/Qwen4-35B-A3B';
const DECEMBER = new Date('2026-12-10T12:00:00.000Z');
const MONTH = '2026-12';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function textResponse(body: string, status = 200): Response {
  return new Response(body, { status });
}

class MemoryEvents implements EventSink {
  readonly events: BoardEvent[] = [];
  append(event: BoardEvent): Promise<void> {
    this.events.push(event);
    return Promise.resolve();
  }
  read(runId: string, fromSeq = 0): Promise<BoardEvent[]> {
    return Promise.resolve(this.events.filter(e => e.runId === runId && e.seq >= fromSeq));
  }
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = join(tmpdir(), `pricing-cap-${randomBytes(4).toString('hex')}`);
  await fs.mkdir(dir, { recursive: true });
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

interface SubmittedManifest {
  metadata: { name: string };
  spec: { template: { spec: { containers: Array<{ env: Array<{ name: string; value?: string }> }> } } };
}

function manifestConfig(manifest: SubmittedManifest): Record<string, unknown> {
  const env = manifest.spec.template.spec.containers[0]?.env ?? [];
  return JSON.parse(env.find(e => e.name === 'BOTY_CONFIG')?.value ?? '{}') as Record<string, unknown>;
}

/** Fake GKE API whose pods report the given token counts in their meter line. */
function fakeGkeFetch(
  submitted: SubmittedManifest[],
  podTokens: { input: number; cached: number; output: number },
): typeof fetch {
  return vi.fn((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? 'GET';
    if (method === 'POST' && url.endsWith('/jobs')) {
      submitted.push(JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as SubmittedManifest);
      return Promise.resolve(jsonResponse({ status: { active: 1 } }, 201));
    }
    if (method === 'GET' && url.includes('/jobs/')) {
      return Promise.resolve(jsonResponse({ status: { succeeded: 1 } }));
    }
    if (method === 'GET' && url.includes('/pods?labelSelector=')) {
      return Promise.resolve(
        jsonResponse({
          items: [
            {
              metadata: { name: 'pod-1' },
              status: { containerStatuses: [{ name: 'boty-kernel', state: { terminated: { exitCode: 0 } } }] },
            },
          ],
        }),
      );
    }
    if (method === 'GET' && url.includes('/pods/pod-1/log')) {
      const logs = [
        JSON.stringify({ type: 'token_delta', turn: 1, delta: 'done' }),
        JSON.stringify({
          type: 'meter',
          turn: 1,
          input_tokens: podTokens.input,
          cached_tokens: podTokens.cached,
          output_tokens: podTokens.output,
          cost_usd: 0,
        }),
        JSON.stringify({ type: 'done', stop_reason: 'completed', turns: 1 }),
      ].join('\n');
      return Promise.resolve(textResponse(logs));
    }
    return Promise.resolve(textResponse('not found', 404));
  });
}

/** Locate (or build) the real `boty-kernel` binary. */
function findKernelBinary(): string | undefined {
  const candidates = [
    join(process.cwd(), 'target', 'release', 'boty-kernel'),
    join(process.cwd(), 'target', 'debug', 'boty-kernel'),
  ];
  const found = candidates.find(candidate => existsSync(candidate));
  if (found !== undefined) return found;
  // CI's TypeScript job has no cargo; try once, then let the test skip.
  spawnSync('cargo', ['build', '-p', 'boty-kernel', '--bin', 'boty-kernel'], {
    cwd: process.cwd(),
    stdio: 'ignore',
    timeout: 600_000,
  });
  return candidates.find(candidate => existsSync(candidate));
}

interface FakeModelServer {
  url: string;
  /** Every request body the kernel actually sent. */
  requests: Array<Record<string, unknown>>;
  close: () => Promise<void>;
}

/**
 * Fake HF router: an HTTP server the real kernel calls. It answers with a bash
 * tool call and huge token counts (1M input + 100k output on Qwen = $0.096).
 */
async function startFakeModelServer(): Promise<FakeModelServer> {
  const requests: Array<Record<string, unknown>> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf-8');
      requests.push(JSON.parse(raw.length > 0 ? raw : '{}') as Record<string, unknown>);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const toolCallChunk = {
        id: 'chatcmpl-tool',
        object: 'chat.completion.chunk',
        choices: [
          {
            index: 0,
            delta: {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: 'call_1',
                  type: 'function',
                  function: { name: 'bash', arguments: JSON.stringify({ command: 'echo hi' }) },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      };
      const usageChunk = {
        id: 'chatcmpl-tool',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
        usage: {
          prompt_tokens: 1_000_000,
          completion_tokens: 100_000,
          prompt_tokens_details: { cached_tokens: 0 },
        },
      };
      res.write(`data: ${JSON.stringify(toolCallChunk)}\n\n`);
      res.write(`data: ${JSON.stringify(usageChunk)}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: (): Promise<void> => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

/** Run the real `boty-kernel run` binary with the given RunConfig JSON. */
async function runKernelBinary(
  binary: string,
  config: Record<string, unknown>,
  dir: string,
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  // Each pod gets its own session/workdir, like a fresh GKE pod.
  const podDir = join(dir, randomBytes(4).toString('hex'));
  const sessionDir = join(podDir, 'session');
  const workdir = join(podDir, 'work');
  await fs.mkdir(workdir, { recursive: true });
  const taskPath = join(podDir, 'task.md');
  await fs.writeFile(taskPath, 'Do the work', 'utf-8');
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of [
    'HF_TOKEN',
    'HF_API_KEY',
    'OPENAI_API_KEY',
    'GCP_PROJECT_ID',
    'BOTY_TRACE_ENABLED',
    'OTEL_EXPORTER_OTLP_ENDPOINT',
    'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
  ]) {
    delete env[key];
  }
  return new Promise(resolve => {
    const child = spawn(
      binary,
      [
        'run',
        '--session',
        sessionDir,
        '--workdir',
        workdir,
        '--config',
        JSON.stringify(config),
        '--task',
        taskPath,
      ],
      { env, cwd: podDir },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf-8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf-8');
    });
    child.on('close', (code: number | null) => resolve({ stdout, stderr, code }));
  });
}

/**
 * Fake GKE API whose pod runs the REAL `boty-kernel` binary with the manifest's
 * BOTY_CONFIG, so the pod log is genuine kernel output (meter + done events).
 */
function fakeGkeFetchRunningKernel(
  submitted: SubmittedManifest[],
  binary: string,
  workRoot: string,
): { fetchFn: typeof fetch; podLogs: () => string } {
  const pods = new Map<string, { logs: string; exitCode: number }>();
  const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? 'GET';
    if (method === 'POST' && url.endsWith('/jobs')) {
      const manifest = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as SubmittedManifest;
      submitted.push(manifest);
      const run = await runKernelBinary(binary, manifestConfig(manifest), workRoot);
      pods.set(`${manifest.metadata.name}-pod`, { logs: run.stdout, exitCode: run.code ?? 1 });
      return jsonResponse({ status: { active: 1 } }, 201);
    }
    if (method === 'GET' && url.includes('/jobs/')) {
      return jsonResponse({ status: { succeeded: 1 } });
    }
    if (method === 'GET' && url.includes('/pods?labelSelector=')) {
      const selector = decodeURIComponent(url.split('labelSelector=')[1] ?? '');
      const jobName = selector.replace(/^job-name=/, '');
      const pod = pods.get(`${jobName}-pod`);
      return jsonResponse({
        items: [
          {
            metadata: { name: `${jobName}-pod` },
            status: {
              containerStatuses: [
                {
                  name: 'boty-kernel',
                  state: { terminated: { exitCode: pod?.exitCode ?? 1 } },
                },
              ],
            },
          },
        ],
      });
    }
    if (method === 'GET' && url.includes('/pods/') && url.includes('/log')) {
      const podName = decodeURIComponent(url.split('/pods/')[1]?.split('/log')[0] ?? '');
      return textResponse(pods.get(podName)?.logs ?? '');
    }
    return textResponse('not found', 404);
  });
  return {
    fetchFn,
    podLogs: (): string => Array.from(pods.values()).map(pod => pod.logs).join('\n'),
  };
}

function builderThenVerifierDag(): DagSpec {
  const budget = { maxAttempts: 1, timeoutMs: 30_000 };
  return {
    nodes: [
      { id: 'builder', role: 'builder', task: 'Build', fileScope: ['.'], inputs: [], budget },
      { id: 'verifier', role: 'verifier', task: 'Verify', fileScope: ['.'], inputs: ['builder'], budget },
    ],
    edges: [{ from: 'builder', to: 'verifier' }],
    maxParallelism: 1,
    totalBudgetCap: 2,
  };
}

function singleBuilderDag(): DagSpec {
  return {
    nodes: [
      {
        id: 'builder',
        role: 'builder',
        task: 'Build',
        fileScope: ['.'],
        inputs: [],
        budget: { maxAttempts: 1, timeoutMs: 30_000 },
      },
    ],
    edges: [],
    maxParallelism: 1,
    totalBudgetCap: 1,
  };
}

describe('per-pod cost limit', () => {
  it('(a) an end-to-end GKE-mode run cannot spend past its stop', async ctx => {
    const binary = findKernelBinary();
    if (binary === undefined) {
      ctx.skip();
      return;
    }

    const db = new MemorySpendDb();
    const events = new MemoryEvents();
    const capUsd = 0.10;
    const guard = new HfSpendGuard(new DocumentSpendLedger(db), {
      capUsd,
      now: (): Date => DECEMBER,
      events,
    });

    // One kernel turn: 1M input + 100k output on Qwen = $0.096.
    const settledCostUsd = priceModelCall(QWEN, {
      inputTokens: 1_000_000,
      outputTokens: 100_000,
      cachedInputTokens: 0,
    });
    expect(settledCostUsd).toBeCloseTo(0.096, 8);

    const modelServer = await startFakeModelServer();
    const submitted: SubmittedManifest[] = [];
    try {
      await withTempDir(async testDir => {
        const fakeGke = fakeGkeFetchRunningKernel(submitted, binary, join(testDir, 'pod'));
        const runner = new GkeBotyRunner({
          clusterEndpoint: 'https://gke.test.local',
          pollIntervalMs: 5,
          fetchFn: fakeGke.fetchFn,
          getAccessToken: (): Promise<string> => Promise.resolve('fake-token'),
        });
        const builder = new GkeBotyRuntime({
          runner,
          ticketId: 'ticket-cap',
          role: 'builder',
          model: QWEN,
          baseUrl: modelServer.url,
          guard,
        });

        const result = await new DagExecutor({
          repoPath: testDir,
          boardPath: join(testDir, 'board.jsonl'),
          roleRuntimes: new Map<string, Runtime>([['builder', builder]]),
          hfSpend: { guard, runId: 'ticket-cap' },
        }).execute(singleBuilderDag());

        // The pod's stop is the manifest's max_cost_usd: what's left under the
        // monthly cap, never above the $0.25 per-pod ceiling.
        expect(submitted).toHaveLength(1);
        const cfg = manifestConfig(submitted[0] as SubmittedManifest);
        const reservationUsd = cfg['max_cost_usd'] as number;
        expect(reservationUsd).toBeCloseTo(capUsd, 10);
        expect(reservationUsd).toBeLessThan(DEFAULT_POD_MAX_COST_USD);
        expect(cfg['base_url']).toBe(modelServer.url);

        // The real kernel refused the second model call BEFORE sending it:
        // $0.096 spent + 32_000 max_tokens * $0.36/M worst case > $0.10 cap.
        expect(modelServer.requests).toHaveLength(1);
        const firstRequest = modelServer.requests[0] as Record<string, unknown>;
        expect(firstRequest['max_tokens']).toBe(32_000);

        // The pod log is real kernel output: it stopped on max_cost_usd after
        // one turn and reported the actual cost.
        const doneLine = fakeGke
          .podLogs()
          .split('\n')
          .map(line => line.trim())
          .filter(line => line.startsWith('{'))
          .map(line => JSON.parse(line) as Record<string, unknown>)
          .find(event => event['type'] === 'done');
        expect(doneLine?.['stop_reason']).toBe('max_cost_usd');
        expect(doneLine?.['turns']).toBe(1);
        expect(doneLine?.['total_cost_usd'] as number).toBeCloseTo(settledCostUsd, 8);

        // The run settles the actual cost, not the reservation.
        const callDoc = [...db.docs.entries()].find(
          ([path]) => path.startsWith(spendCallPath(MONTH, 'ticket-cap:builder:1')),
        )?.[1];
        expect(callDoc?.['state']).toBe('settled');
        expect(callDoc?.['costUsd'] as number).toBeCloseTo(settledCostUsd, 8);
        expect(callDoc?.['reservedUsd'] as number).toBeCloseTo(settledCostUsd, 8);
        // No router-reported cost in the fake response -> computed, never hf_billed.
        expect(callDoc?.['costSource']).toBe('computed');

        // Month ledger: reservation minus release equals the settled cost,
        // exact to 6 decimals.
        const monthTotal = db.docs.get(spendMonthPath(MONTH))?.['totalUsd'] as number;
        const releaseUsd = reservationUsd - settledCostUsd;
        expect(Number((reservationUsd - releaseUsd).toFixed(6))).toBe(
          Number(settledCostUsd.toFixed(6)),
        );
        expect(Number(monthTotal.toFixed(6))).toBe(Number(settledCostUsd.toFixed(6)));
        expect(monthTotal).toBeLessThanOrEqual(capUsd);
        expect(result.success).toBe(true);
      });
    } finally {
      await modelServer.close();
    }
  });

  it('(a2) a second pod only gets what is left and its kernel refuses the call up front', async ctx => {
    const binary = findKernelBinary();
    if (binary === undefined) {
      ctx.skip();
      return;
    }

    const db = new MemorySpendDb();
    const capUsd = 0.10;
    const guard = new HfSpendGuard(new DocumentSpendLedger(db), {
      capUsd,
      now: (): Date => DECEMBER,
    });
    const perPodCost = priceModelCall(QWEN, {
      inputTokens: 1_000_000,
      outputTokens: 100_000,
      cachedInputTokens: 0,
    });

    const modelServer = await startFakeModelServer();
    const submitted: SubmittedManifest[] = [];
    try {
      await withTempDir(async testDir => {
        const fakeGke = fakeGkeFetchRunningKernel(submitted, binary, join(testDir, 'pod'));
        const runner = new GkeBotyRunner({
          clusterEndpoint: 'https://gke.test.local',
          pollIntervalMs: 5,
          fetchFn: fakeGke.fetchFn,
          getAccessToken: (): Promise<string> => Promise.resolve('fake-token'),
        });
        const runtimeFor = (role: string): GkeBotyRuntime =>
          new GkeBotyRuntime({
            runner,
            ticketId: 'ticket-two',
            role,
            model: QWEN,
            baseUrl: modelServer.url,
            guard,
          });

        await new DagExecutor({
          repoPath: testDir,
          boardPath: join(testDir, 'board.jsonl'),
          roleRuntimes: new Map<string, Runtime>([
            ['builder', runtimeFor('builder')],
            ['verifier', runtimeFor('verifier')],
          ]),
          hfSpend: { guard, runId: 'ticket-two' },
        }).execute(builderThenVerifierDag());

        expect(submitted).toHaveLength(2);
        const firstCfg = manifestConfig(submitted[0] as SubmittedManifest);
        expect(firstCfg['max_cost_usd']).toBeCloseTo(capUsd, 10);
        const secondCfg = manifestConfig(submitted[1] as SubmittedManifest);
        expect(secondCfg['max_cost_usd'] as number).toBeCloseTo(capUsd - perPodCost, 10);
        expect(secondCfg['max_cost_usd'] as number).toBeLessThan(DEFAULT_POD_MAX_COST_USD);

        // Only the builder's call reached the model server: the verifier pod's
        // kernel refused its call because the worst case ($0.01152 for 32_000
        // output tokens) does not fit in the $0.004 it was given.
        expect(modelServer.requests).toHaveLength(1);
        const doneLines = fakeGke
          .podLogs()
          .split('\n')
          .map(line => line.trim())
          .filter(line => line.startsWith('{'))
          .map(line => JSON.parse(line) as Record<string, unknown>)
          .filter(event => event['type'] === 'done');
        expect(doneLines).toHaveLength(2);
        expect(doneLines[0]?.['stop_reason']).toBe('max_cost_usd');
        expect(doneLines[0]?.['turns']).toBe(1);
        expect(doneLines[1]?.['stop_reason']).toBe('max_cost_usd');
        expect(doneLines[1]?.['turns']).toBe(0);

        // Month-to-date spend never passes the cap.
        const monthTotal = db.docs.get(spendMonthPath(MONTH))?.['totalUsd'] as number;
        expect(monthTotal).toBeLessThanOrEqual(capUsd);
      });
    } finally {
      await modelServer.close();
    }
  });

  it('(b) run-ticket cannot start a pod without a cost limit: manifest must contain max_cost_usd', () => {
    const cfg = resolveGkeBotyConfig({ namespace: 'boty' });
    expect(() =>
      buildBotyJobManifest(
        'boty-t1-builder-abc123',
        { ticketId: 'T-1', role: 'builder', task: 'Do work' },
        cfg,
      ),
    ).toThrow(/max_cost_usd is required/);

    const manifest = buildBotyJobManifest(
      'boty-t1-builder-abc123',
      { ticketId: 'T-1', role: 'builder', task: 'Do work', maxCostUsd: 0.25 },
      cfg,
    );
    expect(manifestConfig(manifest as unknown as SubmittedManifest)['max_cost_usd']).toBe(0.25);
  });

  it('(b) GkeBotyRuntime always writes max_cost_usd into BOTY_CONFIG', async () => {
    const submitted: SubmittedManifest[] = [];
    const runner = new GkeBotyRunner({
      clusterEndpoint: 'https://gke.test.local',
      pollIntervalMs: 5,
      fetchFn: fakeGkeFetch(submitted, { input: 1_000, cached: 0, output: 100 }),
      getAccessToken: (): Promise<string> => Promise.resolve('fake-token'),
    });
    const runtime = new GkeBotyRuntime({
      runner,
      ticketId: 'ticket-manifest',
      role: 'builder',
      model: QWEN,
    });
    await runtime.complete({ messages: [{ role: 'user', content: 'go' }] });
    expect(manifestConfig(submitted[0] as SubmittedManifest)['max_cost_usd']).toBe(
      DEFAULT_POD_MAX_COST_USD,
    );
  });

  it('(c) with little left under the cap, maxCostUsd equals what is left', async () => {
    const db = new MemorySpendDb();
    const guard = new HfSpendGuard(new DocumentSpendLedger(db), {
      capUsd: 0.30,
      now: (): Date => DECEMBER,
    });
    // Seed $0.28 of month-to-date spend.
    await guard.beginCall({ callId: 'seed', runId: 'run-seed', model: QWEN, ...HF_PRICES.defaultNextCall });
    await guard.finishCall({
      callId: 'seed',
      runId: 'run-seed',
      seq: 1,
      model: QWEN,
      inputTokens: 4_000_000,
      outputTokens: 100_000,
      cachedInputTokens: 0,
    });
    const spent = db.docs.get(spendMonthPath(MONTH))?.['totalUsd'] as number;
    expect(spent).toBeCloseTo(0.276, 8);

    const decision = await guard.reservePodCap({
      callId: 'ticket-low:builder:1',
      runId: 'ticket-low',
      model: QWEN,
    });
    expect(decision.allowed).toBe(true);
    if (decision.allowed) {
      expect(decision.maxCostUsd).toBeCloseTo(0.30 - spent, 10);
      expect(decision.maxCostUsd).toBeLessThan(DEFAULT_POD_MAX_COST_USD);
    }
    // The reservation is counted against the cap up front.
    expect(db.docs.get(spendMonthPath(MONTH))?.['totalUsd']).toBeCloseTo(0.30, 10);
    expect(db.docs.get(spendCallPath(MONTH, 'ticket-low:builder:1'))).toMatchObject({
      state: 'reserved',
      reservedUsd: 0.30 - spent,
    });

    // Nothing left -> the pod is refused.
    const denied = await guard.reservePodCap({
      callId: 'ticket-low:verifier:1',
      runId: 'ticket-low',
      model: QWEN,
    });
    expect(denied.allowed).toBe(false);
  });

  it('records cost_source: hf_billed only when the router reports a cost', async () => {
    const db = new MemorySpendDb();
    const events = new MemoryEvents();
    const guard = new HfSpendGuard(new DocumentSpendLedger(db), {
      capUsd: 50,
      now: (): Date => DECEMBER,
      events,
    });

    // Router reported a cost -> hf_billed.
    await guard.beginCall({ callId: 'billed', runId: 'run-src', model: QWEN, ...HF_PRICES.defaultNextCall });
    const billed = await guard.finishCall({
      callId: 'billed',
      runId: 'run-src',
      seq: 1,
      model: QWEN,
      inputTokens: 1_000_000,
      outputTokens: 0,
      cachedInputTokens: 0,
      hfCostUsd: 0.061,
    });
    expect(billed.event.data.costSource).toBe('hf_billed');
    expect(billed.event.data.hfCostUsd).toBe(0.061);
    expect(db.docs.get(spendCallPath(MONTH, 'billed'))).toMatchObject({
      state: 'settled',
      costSource: 'hf_billed',
      hfCostUsd: 0.061,
    });

    // No router cost -> computed, and never labelled hf_billed.
    await guard.beginCall({ callId: 'computed', runId: 'run-src', model: QWEN, ...HF_PRICES.defaultNextCall });
    const computed = await guard.finishCall({
      callId: 'computed',
      runId: 'run-src',
      seq: 2,
      model: QWEN,
      inputTokens: 1_000_000,
      outputTokens: 0,
      cachedInputTokens: 0,
    });
    expect(computed.event.data.costSource).toBe('computed');
    expect(computed.event.data.hfCostUsd).toBeUndefined();
    const computedDoc = db.docs.get(spendCallPath(MONTH, 'computed'));
    expect(computedDoc).toMatchObject({ state: 'settled', costSource: 'computed' });
    expect(computedDoc?.['hfCostUsd']).toBeUndefined();

    // A pod settle with no router cost is computed too.
    const podCallId = 'ticket-src:builder:1';
    await guard.reservePodCap({ callId: podCallId, runId: 'ticket-src', model: QWEN });
    await guard.settlePodCall({ callId: podCallId, costUsd: 0.01 });
    expect(db.docs.get(spendCallPath(MONTH, podCallId))).toMatchObject({
      costSource: 'computed',
      costUsd: 0.01,
    });
  });

  it('settles actual cost and releases the unused reservation, including on failure', async () => {
    const db = new MemorySpendDb();
    const guard = new HfSpendGuard(new DocumentSpendLedger(db), {
      capUsd: 50,
      now: (): Date => DECEMBER,
    });
    const callId = 'ticket-settle:builder:1';
    const reserved = await guard.reservePodCap({ callId, runId: 'ticket-settle', model: QWEN });
    expect(reserved.allowed).toBe(true);
    expect(db.docs.get(spendMonthPath(MONTH))?.['totalUsd']).toBeCloseTo(0.25, 10);

    await guard.settlePodCall({ callId, costUsd: 0.01 });
    expect(db.docs.get(spendMonthPath(MONTH))?.['totalUsd']).toBeCloseTo(0.01, 10);
    expect(db.docs.get(spendCallPath(MONTH, callId))?.['reservedUsd']).toBeCloseTo(0.01, 10);
  });

  it('settles a FAILED pod: the reservation is released down to the real cost', async () => {
    const db = new MemorySpendDb();
    const guard = new HfSpendGuard(new DocumentSpendLedger(db), {
      capUsd: 50,
      now: (): Date => DECEMBER,
    });
    const podLogs = [
      JSON.stringify({
        type: 'meter',
        turn: 1,
        input_tokens: 40_000,
        cached_tokens: 5_000,
        output_tokens: 1_800,
        cost_usd: 0.002763,
      }),
      'fatal: Authentication failed',
    ].join('\n');
    const expectedCost = priceModelCall(QWEN, {
      inputTokens: 40_000,
      outputTokens: 1_800,
      cachedInputTokens: 5_000,
    });

    const fetchFn = vi.fn((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      if (method === 'POST' && url.endsWith('/jobs')) {
        return Promise.resolve(jsonResponse({ status: { active: 1 } }, 201));
      }
      if (method === 'GET' && url.includes('/jobs/')) {
        return Promise.resolve(jsonResponse({ status: { failed: 1 } }));
      }
      if (method === 'GET' && url.includes('/pods?labelSelector=')) {
        return Promise.resolve(
          jsonResponse({
            items: [
              {
                metadata: { name: 'pod-failed' },
                status: {
                  containerStatuses: [
                    { name: 'boty-kernel', state: { terminated: { exitCode: 128, message: 'git push failed' } } },
                  ],
                },
              },
            ],
          }),
        );
      }
      if (method === 'GET' && url.includes('/pods/pod-failed/log')) {
        return Promise.resolve(textResponse(podLogs));
      }
      return Promise.resolve(textResponse('not found', 404));
    });

    const runner = new GkeBotyRunner({
      clusterEndpoint: 'https://gke.test.local',
      pollIntervalMs: 5,
      fetchFn: fetchFn as unknown as typeof fetch,
      getAccessToken: (): Promise<string> => Promise.resolve('fake-token'),
    });
    const runtime = new GkeBotyRuntime({
      runner,
      ticketId: 'ticket-failed-pod',
      role: 'builder',
      model: QWEN,
    });

    await withTempDir(async testDir => {
      const result = await new DagExecutor({
        repoPath: testDir,
        boardPath: join(testDir, 'board.jsonl'),
        roleRuntimes: new Map([['builder', runtime]]),
        hfSpend: { guard, runId: 'ticket-failed-pod' },
      }).execute(singleBuilderDag());

      // The pod really failed...
      expect(result.success).toBe(false);
      expect(result.nodeExecutions.get('builder')?.status).toBe('failed');
      expect(result.nodeExecutions.get('builder')?.error).toBe('git push failed');

      // ...and its spend was settled: the $0.25 reservation is released down to
      // the exact cost, not kept at the full reservation.
      const callEntry = [...db.docs.entries()].find(([path]) =>
        path.startsWith(spendCallPath(MONTH, 'ticket-failed-pod:builder:1')),
      );
      expect(callEntry?.[1]).toMatchObject({ state: 'settled', costSource: 'computed' });
      expect(callEntry?.[1]['costUsd'] as number).toBeCloseTo(expectedCost, 8);
      expect(db.docs.get(spendMonthPath(MONTH))?.['totalUsd'] as number).toBeCloseTo(expectedCost, 8);
    });
  });

  it('a repair attempt and a same-month rerun each get a fresh reservation and start a pod', async () => {
    const db = new MemorySpendDb();
    const guard = new HfSpendGuard(new DocumentSpendLedger(db), {
      capUsd: 50,
      now: (): Date => DECEMBER,
    });
    const submitted: SubmittedManifest[] = [];
    const fetchFn = fakeGkeFetch(submitted, { input: 10_000, cached: 0, output: 500 });
    const runner = new GkeBotyRunner({
      clusterEndpoint: 'https://gke.test.local',
      pollIntervalMs: 5,
      fetchFn,
      getAccessToken: (): Promise<string> => Promise.resolve('fake-token'),
    });
    const runtime = new GkeBotyRuntime({
      runner,
      ticketId: 'ticket-rerun',
      role: 'builder',
      model: QWEN,
      guard,
    });

    await withTempDir(async testDir => {
      const run = (): Promise<{ success: boolean }> =>
        new DagExecutor({
          repoPath: testDir,
          boardPath: join(testDir, 'board.jsonl'),
          roleRuntimes: new Map([['builder', runtime]]),
          hfSpend: { guard, runId: 'ticket-rerun' },
        }).execute(singleBuilderDag());

      // First attempt, then a repair attempt, then a same-month rerun: all three
      // reuse the same node id and attempt number, so only a unique attempt id
      // keeps them from colliding with an already-settled call.
      expect((await run()).success).toBe(true);
      expect((await run()).success).toBe(true);
      expect((await run()).success).toBe(true);

      expect(submitted).toHaveLength(3);
      for (const manifest of submitted) {
        const cfg = manifestConfig(manifest);
        expect(cfg['max_cost_usd'] as number).toBeGreaterThan(0);
      }

      const callDocs = [...db.docs.entries()].filter(([path]) =>
        path.startsWith(spendCallPath(MONTH, 'ticket-rerun:builder:1')),
      );
      // The attempt id appended to the reservation call id is 128-bit (32 hex).
      for (const [path] of callDocs) {
        const attemptId = path.slice(path.lastIndexOf(':') + 1).replace(/\.json$/, '');
        expect(attemptId).toMatch(/^[0-9a-f]{32}$/);
      }
      expect(callDocs).toHaveLength(3);
      for (const [, doc] of callDocs) {
        expect(doc['state']).toBe('settled');
        expect(doc['costUsd'] as number).toBeGreaterThan(0);
      }
    });
  });

  it('an ambiguous create error (500/504/409) keeps the $0.25 reservation and deletes the job', async () => {
    for (const status of [500, 504, 409]) {
      const db = new MemorySpendDb();
      const guard = new HfSpendGuard(new DocumentSpendLedger(db), {
        capUsd: 50,
        now: (): Date => DECEMBER,
      });
      const deletedUrls: string[] = [];
      const fetchFn = vi.fn(
        (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          const method = init?.method ?? 'GET';
          if (method === 'POST' && url.endsWith('/jobs')) {
            // The apiserver created the Job but the response was lost/errored.
            return Promise.resolve(textResponse('apiserver exploded', status));
          }
          if (method === 'DELETE' && url.includes('/jobs/')) {
            deletedUrls.push(url);
            return Promise.resolve(jsonResponse({ status: 'Success' }));
          }
          return Promise.resolve(textResponse('not found', 404));
        },
      );

      const runner = new GkeBotyRunner({
        clusterEndpoint: 'https://gke.test.local',
        pollIntervalMs: 5,
        fetchFn: fetchFn as unknown as typeof fetch,
        getAccessToken: (): Promise<string> => Promise.resolve('fake-token'),
      });
      const runtime = new GkeBotyRuntime({
        runner,
        ticketId: `ticket-ambig-${status}`,
        role: 'builder',
        model: QWEN,
        guard,
      });

      await withTempDir(async testDir => {
        const result = await new DagExecutor({
          repoPath: testDir,
          boardPath: join(testDir, 'board.jsonl'),
          roleRuntimes: new Map([['builder', runtime]]),
          hfSpend: { guard, runId: `ticket-ambig-${status}` },
        }).execute(singleBuilderDag());

        expect(result.success).toBe(false);
        // The full $0.25 reservation is still held: the pod may have run.
        expect(db.docs.get(spendMonthPath(MONTH))?.['totalUsd']).toBeCloseTo(0.25, 10);
        const callEntry = [...db.docs.entries()].find(([path]) =>
          path.startsWith(spendCallPath(MONTH, `ticket-ambig-${status}:builder:1`)),
        );
        expect(callEntry?.[1]).toMatchObject({
          state: 'reserved',
          usageUnknown: true,
          usageUnknownReason: 'k8s_create_error_ambiguous',
          reservedUsd: 0.25,
        });
        // ...and the Job was deleted by name.
        expect(deletedUrls).toHaveLength(1);
        expect(deletedUrls[0]).toContain('/jobs/boty-ticket-ambig-');
      });
    }
  });

  it('a definite create rejection (403) releases the reservation and issues no delete', async () => {
    const db = new MemorySpendDb();
    const guard = new HfSpendGuard(new DocumentSpendLedger(db), {
      capUsd: 50,
      now: (): Date => DECEMBER,
    });
    const deletedUrls: string[] = [];
    const fetchFn = vi.fn(
      (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? 'GET';
        if (method === 'POST' && url.endsWith('/jobs')) {
          return Promise.resolve(textResponse('Forbidden', 403));
        }
        if (method === 'DELETE' && url.includes('/jobs/')) {
          deletedUrls.push(url);
          return Promise.resolve(jsonResponse({ status: 'Success' }));
        }
        return Promise.resolve(textResponse('not found', 404));
      },
    );
    const runner = new GkeBotyRunner({
      clusterEndpoint: 'https://gke.test.local',
      pollIntervalMs: 5,
      fetchFn: fetchFn as unknown as typeof fetch,
      getAccessToken: (): Promise<string> => Promise.resolve('fake-token'),
    });
    const runtime = new GkeBotyRuntime({
      runner,
      ticketId: 'ticket-403',
      role: 'builder',
      model: QWEN,
      guard,
    });

    await withTempDir(async testDir => {
      const result = await new DagExecutor({
        repoPath: testDir,
        boardPath: join(testDir, 'board.jsonl'),
        roleRuntimes: new Map([['builder', runtime]]),
        hfSpend: { guard, runId: 'ticket-403' },
      }).execute(singleBuilderDag());
      expect(result.success).toBe(false);
      expect(db.docs.get(spendMonthPath(MONTH))?.['totalUsd']).toBeCloseTo(0, 10);
      expect(deletedUrls).toHaveLength(0);
    });
  });

  it('settles a MIXED pod per call at max(billed, computed)', async () => {
    const db = new MemorySpendDb();
    const guard = new HfSpendGuard(new DocumentSpendLedger(db), {
      capUsd: 50,
      now: (): Date => DECEMBER,
    });

    // Call 1: router billed $0.03 (far above its price-table cost).
    // Call 2: unbilled, 13_000 prompt tokens -> $0.00078 from the price table.
    const unbilledComputed = priceModelCall(QWEN, {
      inputTokens: 13_000,
      outputTokens: 0,
      cachedInputTokens: 0,
    });
    expect(unbilledComputed).toBeCloseTo(0.00078, 12);
    const expected = 0.03 + unbilledComputed;
    expect(expected).toBeCloseTo(0.03078, 12);

    const logs = [
      JSON.stringify({ type: 'token_delta', turn: 1, delta: 'done' }),
      JSON.stringify({
        type: 'meter',
        turn: 1,
        context_tokens: 1_000,
        input_tokens: 1_000,
        cached_tokens: 0,
        output_tokens: 100,
        cost_usd: 0.03,
        hf_cost_usd: 0.03,
      }),
      JSON.stringify({
        type: 'meter',
        turn: 2,
        context_tokens: 13_000,
        input_tokens: 14_000,
        cached_tokens: 0,
        output_tokens: 100,
        cost_usd: expected,
      }),
      JSON.stringify({ type: 'done', stop_reason: 'completed', turns: 2, total_cost_usd: expected }),
    ].join('\n');

    const fetchFn = vi.fn(
      (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? 'GET';
        if (method === 'POST' && url.endsWith('/jobs')) {
          return Promise.resolve(jsonResponse({ status: { active: 1 } }, 201));
        }
        if (method === 'GET' && url.includes('/jobs/')) {
          return Promise.resolve(jsonResponse({ status: { succeeded: 1 } }));
        }
        if (method === 'GET' && url.includes('/pods?labelSelector=')) {
          return Promise.resolve(
            jsonResponse({
              items: [
                {
                  metadata: { name: 'pod-1' },
                  status: {
                    containerStatuses: [{ name: 'boty-kernel', state: { terminated: { exitCode: 0 } } }],
                  },
                },
              ],
            }),
          );
        }
        if (method === 'GET' && url.includes('/pods/pod-1/log')) {
          return Promise.resolve(textResponse(logs));
        }
        return Promise.resolve(textResponse('not found', 404));
      },
    );

    const runner = new GkeBotyRunner({
      clusterEndpoint: 'https://gke.test.local',
      pollIntervalMs: 5,
      fetchFn: fetchFn as unknown as typeof fetch,
      getAccessToken: (): Promise<string> => Promise.resolve('fake-token'),
    });
    const runtime = new GkeBotyRuntime({
      runner,
      ticketId: 'ticket-mixed',
      role: 'builder',
      model: QWEN,
      guard,
    });

    await withTempDir(async testDir => {
      const result = await new DagExecutor({
        repoPath: testDir,
        boardPath: join(testDir, 'board.jsonl'),
        roleRuntimes: new Map([['builder', runtime]]),
        hfSpend: { guard, runId: 'ticket-mixed' },
      }).execute(singleBuilderDag());
      expect(result.success).toBe(true);

      const callDoc = [...db.docs.entries()].find(([path]) =>
        path.startsWith(spendCallPath(MONTH, 'ticket-mixed:builder:1')),
      )?.[1];
      expect(callDoc?.['state']).toBe('settled');
      // The exact computed figure: $0.03 billed + $0.00078 computed.
      expect(callDoc?.['costUsd'] as number).toBeCloseTo(expected, 12);
      expect(callDoc?.['costUsd'] as number).toBeCloseTo(0.03078, 12);
      // A mixed pod is not a complete router bill.
      expect(callDoc?.['costSource']).toBe('computed');
      expect(db.docs.get(spendMonthPath(MONTH))?.['totalUsd'] as number).toBeCloseTo(expected, 12);
    });
  });

  it('a poll error after job creation keeps the reservation and deletes the job', async () => {
    const db = new MemorySpendDb();
    const reservedEstimate = priceModelCall(QWEN, HF_PRICES.defaultNextCall);
    const guard = new HfSpendGuard(new DocumentSpendLedger(db), {
      capUsd: reservedEstimate,
      now: (): Date => DECEMBER,
    });
    const deletedUrls: string[] = [];
    const fetchFn = vi.fn((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      if (method === 'POST' && url.endsWith('/jobs')) {
        return Promise.resolve(jsonResponse({ status: { active: 1 } }, 201));
      }
      if (method === 'GET' && url.includes('/jobs/')) {
        return Promise.reject(new Error('apiserver unreachable'));
      }
      if (method === 'DELETE' && url.includes('/jobs/')) {
        deletedUrls.push(url);
        return Promise.resolve(jsonResponse({ status: 'Success' }));
      }
      return Promise.resolve(textResponse('not found', 404));
    });

    const runner = new GkeBotyRunner({
      clusterEndpoint: 'https://gke.test.local',
      pollIntervalMs: 5,
      fetchFn: fetchFn as unknown as typeof fetch,
      getAccessToken: (): Promise<string> => Promise.resolve('fake-token'),
    });
    const runtime = new GkeBotyRuntime({
      runner,
      ticketId: 'ticket-poll-err',
      role: 'builder',
      model: QWEN,
    });

    await withTempDir(async testDir => {
      const result = await new DagExecutor({
        repoPath: testDir,
        boardPath: join(testDir, 'board.jsonl'),
        roleRuntimes: new Map([['builder', runtime]]),
        hfSpend: { guard, runId: 'ticket-poll-err' },
      }).execute(singleBuilderDag());

      expect(result.success).toBe(false);
      expect(result.nodeExecutions.get('builder')?.status).toBe('failed');

      // The pod may have spent money: the full reservation is still held.
      expect(db.docs.get(spendMonthPath(MONTH))?.['totalUsd']).toBeCloseTo(reservedEstimate, 8);
      const callEntry = [...db.docs.entries()].find(([path]) =>
        path.startsWith(spendCallPath(MONTH, 'ticket-poll-err:builder:1')),
      );
      expect(callEntry?.[1]).toMatchObject({
        state: 'reserved',
        usageUnknown: true,
        usageUnknownReason: 'k8s_poll_error',
        reservedUsd: reservedEstimate,
      });

      // ...and the k8s Job was deleted through the runner's own path.
      expect(deletedUrls).toHaveLength(1);
    });
  });
});
