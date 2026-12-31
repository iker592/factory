/**
 * GKE Autopilot Job/Pod runner for headless `boty-kernel run` executions.
 *
 * Uses the Kubernetes batch/v1 Jobs API over native fetch (or node:https when
 * verifying a custom GKE cluster CA certificate) with GCP Application Default
 * Credentials (metadata server or explicit bearer token) — zero extra npm deps.
 */

import { randomBytes } from 'crypto';
import * as https from 'https';
import { DEFAULT_TELEMETRY_ENDPOINT } from './otel-trace.js';
import { DEFAULT_POD_MAX_COST_USD, priceModelCall, type HfSpendGuard } from './hf-spend.js';
import {
  RuntimeCallError,
  type CompletionRequest,
  type CompletionResponse,
  type Runtime,
  type StreamEvent,
} from './runtime.js';

export const DEFAULT_GKE_CLUSTER_NAME = 'boty-cluster';
export const DEFAULT_GKE_REGION = 'us-east1';
export const DEFAULT_GKE_PROJECT_ID = 'iker-factory';
export const DEFAULT_GKE_NAMESPACE = 'boty';
export const DEFAULT_BOTY_KERNEL_IMAGE =
  'us-east1-docker.pkg.dev/iker-factory/factory/boty-kernel:latest';
export const DEFAULT_TTL_SECONDS_AFTER_FINISHED = 600;
export const DEFAULT_JOB_TIMEOUT_MS = 900_000;
export const DEFAULT_LOG_READ_TIMEOUT_MS = 5_000;
export const DEFAULT_POLL_INTERVAL_MS = 3_000;
export const BOTY_NON_ROOT_UID = 10001;

/** Tool modes the kernel accepts; anything else must abort before a pod starts. */
export const BOTY_MODES = ['freehand', 'standard'] as const;
export type BotyMode = (typeof BOTY_MODES)[number];
/** Mode used when the job's BOTY_MODE env var is unset. */
export const DEFAULT_BOTY_MODE: BotyMode = 'standard';

/**
 * Resolve the pod's tool mode from the job's BOTY_MODE env var.
 * Unset means `standard`; any other value (including empty or whitespace) is
 * an error so nothing silently falls back to a different mode.
 */
export function resolveBotyMode(
  env: NodeJS.ProcessEnv = process.env,
  overrides?: Record<string, string>,
): BotyMode {
  const raw = overrides?.['BOTY_MODE'] ?? env['BOTY_MODE'];
  if (raw === undefined) return DEFAULT_BOTY_MODE;
  if ((BOTY_MODES as readonly string[]).includes(raw)) return raw as BotyMode;
  throw new Error(
    `Invalid BOTY_MODE value ${JSON.stringify(raw)}: expected 'freehand' or 'standard'`,
  );
}

export interface GkeBotyRunnerConfig {
  projectId?: string;
  region?: string;
  clusterName?: string;
  namespace?: string;
  image?: string;
  clusterEndpoint?: string;
  caCertBase64?: string;
  serviceAccountName?: string;
  hfSecretName?: string;
  ttlSecondsAfterFinished?: number;
  defaultTimeoutMs?: number;
  logReadTimeoutMs?: number;
  pollIntervalMs?: number;
  cpu?: string;
  memory?: string;
  ephemeralStorage?: string;
  fetchFn?: typeof fetch;
  getAccessToken?: () => Promise<string>;
}

export interface ResolvedGkeBotyConfig {
  projectId: string;
  region: string;
  clusterName: string;
  namespace: string;
  image: string;
  clusterEndpoint?: string;
  caCertBase64?: string;
  serviceAccountName?: string;
  hfSecretName: string;
  ttlSecondsAfterFinished: number;
  defaultTimeoutMs: number;
  logReadTimeoutMs: number;
  pollIntervalMs: number;
  cpu: string;
  memory: string;
  ephemeralStorage: string;
}

export interface GkeBotyJobRequest {
  ticketId: string;
  role: string;
  task: string;
  /** 32-char lowercase hex trace id shared by every pod of the ticket run. */
  traceId?: string;
  /** Run id recorded on the pod (defaults to the ticket id). */
  runId?: string;
  model?: string;
  baseUrl?: string;
  maxTurns?: number;
  maxCostUsd?: number;
  timeoutMs?: number;
  repo?: string;
  branch?: string;
  baseBranch?: string;
  githubSecretName?: string;
  env?: Record<string, string>;
  /**
   * Aborted when the caller's node budget expires. The poll loop stops
   * immediately, partial pod logs are read, usage is parsed and the K8s Job is
   * deleted, so no orphan poll loop or Job is left behind.
   */
  signal?: AbortSignal;
}

export interface GkeBotyJobUsage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens?: number;
  totalTokens: number;
}

/** Cost source label for one model call inside a pod. */
export interface PodCallCost {
  costSource: 'hf_billed' | 'computed';
  /** Router-reported cost for this call, when present. */
  hfCostUsd?: number;
  /** Tokens for this call, so the price-table cost can be recomputed. */
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
}

export interface GkeBotyJobResult {
  jobName: string;
  namespace: string;
  status: 'succeeded' | 'failed' | 'timed_out';
  exitCode?: number;
  output: string;
  logs: string;
  usage: GkeBotyJobUsage;
  usageKnown: boolean;
  stopReason?: string;
  turns?: number;
  totalCostUsd?: number;
  /** Sum of the HF router's own `hf_cost_usd` values reported by the pod, when present. */
  hfCostUsd?: number;
  /** Per-call cost source labels, in the order the pod reported them. */
  callCosts?: PodCallCost[];
  /** Structured warnings the kernel surfaced (e.g. failed OTLP export). */
  warnings?: string[];
  error?: string;
  /**
   * Why usage is unknown when `usageKnown` is false (e.g. `k8s_delete_failed`
   * when the Job could not be confirmed gone, so partial usage was NOT settled).
   */
  usageUnknownReason?: string;
}

export interface K8sEnvVar {
  name: string;
  value?: string;
  valueFrom?: {
    secretKeyRef: {
      name: string;
      key: string;
      optional?: boolean;
    };
  };
}

export interface K8sJobManifest {
  apiVersion: 'batch/v1';
  kind: 'Job';
  metadata: {
    name: string;
    namespace: string;
    labels: Record<string, string>;
  };
  spec: {
    backoffLimit: number;
    ttlSecondsAfterFinished: number;
    activeDeadlineSeconds: number;
    template: {
      metadata: {
        labels: Record<string, string>;
      };
      spec: {
        restartPolicy: 'Never';
        serviceAccountName?: string;
        securityContext: {
          runAsNonRoot: true;
          runAsUser: number;
          runAsGroup: number;
          fsGroup: number;
          seccompProfile: { type: 'RuntimeDefault' };
        };
        volumes: Array<{ name: string; emptyDir: Record<string, never> }>;
        containers: Array<{
          name: string;
          image: string;
          command: string[];
          args: string[];
          env: K8sEnvVar[];
          securityContext: {
            allowPrivilegeEscalation: false;
            readOnlyRootFilesystem: false;
            capabilities: { drop: ['ALL'] };
          };
          resources: {
            requests: Record<string, string>;
            limits: Record<string, string>;
          };
          volumeMounts: Array<{ name: string; mountPath: string }>;
        }>;
      };
    };
  };
}

interface K8sJobCondition {
  type?: string;
  status?: string;
  reason?: string;
  message?: string;
}

export interface K8sJobResponse {
  metadata?: { name?: string; namespace?: string };
  status?: {
    active?: number;
    succeeded?: number;
    failed?: number;
    conditions?: K8sJobCondition[];
  };
}

interface K8sPodListResponse {
  items?: Array<{
    metadata?: { name?: string };
    status?: {
      phase?: string;
      containerStatuses?: Array<{
        name?: string;
        state?: {
          terminated?: {
            exitCode?: number;
            reason?: string;
            message?: string;
          };
        };
      }>;
    };
  }>;
}

export interface ParsedBotyLogs {
  output: string;
  usage: GkeBotyJobUsage;
  usageKnown: boolean;
  stopReason?: string;
  turns?: number;
  totalCostUsd?: number;
  /** Sum of the HF router's own `hf_cost_usd` values reported by the pod, when present. */
  hfCostUsd?: number;
  /** Per-call cost source labels, in the order the pod reported them. */
  callCosts?: PodCallCost[];
  /** Structured warnings the kernel surfaced (e.g. failed OTLP export). */
  warnings?: string[];
  error?: string;
}

/**
 * HTTP statuses on `POST /jobs` that prove the Job was never created: the
 * apiserver rejected the request outright. Anything else (5xx, 409, timeouts,
 * network errors) is ambiguous — the Job may exist and may already be spending.
 */
const DEFINITE_CREATE_FAILURE_STATUSES = new Set([400, 401, 403, 404, 422]);

/** Result of trying to delete a Job and confirm it is really gone. */
export type JobCleanupState = 'gone' | 'k8s_delete_failed' | 'job_cleanup_unconfirmed';

/**
 * The real DAG node budget (ms) carried by an abort signal, when the caller
 * aborted us on its own node budget timeout. `undefined` otherwise.
 */
export function abortBudgetMsOf(signal?: AbortSignal): number | undefined {
  const reason: unknown = signal?.reason;
  if (reason instanceof RuntimeCallError && reason.budgetMs !== undefined) {
    return reason.budgetMs;
  }
  return undefined;
}

/** A non-2xx response from `POST /jobs`, carrying the HTTP status. */
export class K8sCreateJobError extends Error {
  readonly status: number;
  constructor(status: number, body: string) {
    super(`Kubernetes create Job failed (${status}): ${body}`);
    this.name = 'K8sCreateJobError';
    this.status = status;
  }
  /** True only when the apiserver definitely did not create the Job. */
  get definiteFailure(): boolean {
    return DEFINITE_CREATE_FAILURE_STATUSES.has(this.status);
  }
}

/** Sanitize a string into a valid DNS-1123 Kubernetes name segment. */
export function sanitizeK8sName(raw: string, maxLength = 63): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const truncated = cleaned.slice(0, maxLength).replace(/-+$/g, '');
  return truncated.length > 0 ? truncated : 'boty';
}

export function resolveGkeBotyConfig(
  config: GkeBotyRunnerConfig = {},
  env: NodeJS.ProcessEnv = process.env,
): ResolvedGkeBotyConfig {
  const clusterEndpoint = config.clusterEndpoint ?? env['GKE_CLUSTER_ENDPOINT'];
  const caCertBase64 = config.caCertBase64 ?? env['GKE_CLUSTER_CA_CERT'];
  const serviceAccountName = config.serviceAccountName ?? env['GKE_SERVICE_ACCOUNT'];

  return {
    projectId: config.projectId ?? env['GCP_PROJECT_ID'] ?? DEFAULT_GKE_PROJECT_ID,
    region: config.region ?? env['GCP_REGION'] ?? DEFAULT_GKE_REGION,
    clusterName: config.clusterName ?? env['GKE_CLUSTER_NAME'] ?? DEFAULT_GKE_CLUSTER_NAME,
    namespace: config.namespace ?? env['GKE_NAMESPACE'] ?? DEFAULT_GKE_NAMESPACE,
    image: config.image ?? env['BOTY_KERNEL_IMAGE'] ?? DEFAULT_BOTY_KERNEL_IMAGE,
    ...(clusterEndpoint !== undefined && clusterEndpoint.trim().length > 0
      ? { clusterEndpoint: clusterEndpoint.trim() }
      : {}),
    ...(caCertBase64 !== undefined && caCertBase64.trim().length > 0
      ? { caCertBase64: caCertBase64.trim() }
      : {}),
    ...(serviceAccountName !== undefined && serviceAccountName.trim().length > 0
      ? { serviceAccountName: serviceAccountName.trim() }
      : {}),
    hfSecretName: config.hfSecretName ?? env['GKE_HF_SECRET_NAME'] ?? 'boty-secrets',
    ttlSecondsAfterFinished: config.ttlSecondsAfterFinished ?? DEFAULT_TTL_SECONDS_AFTER_FINISHED,
    defaultTimeoutMs: config.defaultTimeoutMs ?? DEFAULT_JOB_TIMEOUT_MS,
    logReadTimeoutMs: config.logReadTimeoutMs ?? DEFAULT_LOG_READ_TIMEOUT_MS,
    pollIntervalMs: config.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    cpu: config.cpu ?? env['GKE_BOTY_CPU'] ?? '1',
    memory: config.memory ?? env['GKE_BOTY_MEMORY'] ?? '2Gi',
    ephemeralStorage: config.ephemeralStorage ?? env['GKE_BOTY_EPHEMERAL_STORAGE'] ?? '4Gi',
  };
}

/**
 * Obtain a GCP OAuth2 access token from GKE_BEARER_TOKEN or the GCE/Cloud Run
 * metadata server (Application Default Credentials).
 */
export async function defaultGcpAccessTokenProvider(
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<string> {
  const explicit = process.env['GKE_BEARER_TOKEN']?.trim();
  if (explicit) return explicit;

  const response = await fetchFn(
    'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
    {
      headers: { 'Metadata-Flavor': 'Google' },
    },
  );
  if (!response.ok) {
    const body = await response.text();
    throw new Error(
      `Failed to fetch GCP metadata access token (${response.status}): ${body}`,
    );
  }
  const payload = (await response.json()) as { access_token?: string };
  if (!payload.access_token) {
    throw new Error('GCP metadata server response did not include access_token');
  }
  return payload.access_token;
}

/** Build a GKE Autopilot-ready batch/v1 Job manifest for `boty-kernel run`. */
export function buildBotyJobManifest(
  jobName: string,
  req: GkeBotyJobRequest,
  config: ResolvedGkeBotyConfig,
): K8sJobManifest {
  const timeoutMs = req.timeoutMs ?? config.defaultTimeoutMs;
  const activeDeadlineSeconds = Math.max(60, Math.ceil(timeoutMs / 1000));

  const runConfig: Record<string, unknown> = {};
  // Resolve the tool mode FIRST: an invalid BOTY_MODE must abort before any
  // manifest (and therefore any pod) exists.
  runConfig['mode'] = resolveBotyMode(process.env, req.env);
  if (req.model !== undefined) runConfig['model'] = req.model;
  if (req.baseUrl !== undefined) runConfig['base_url'] = req.baseUrl;
  if (req.maxTurns !== undefined) runConfig['max_turns'] = req.maxTurns;
  // A pod must NEVER start without a cost limit: refuse to build the manifest.
  if (req.maxCostUsd === undefined || !Number.isFinite(req.maxCostUsd) || req.maxCostUsd <= 0) {
    throw new Error(
      `Refusing to build GKE Job '${jobName}': max_cost_usd is required (got ${String(req.maxCostUsd)})`,
    );
  }
  runConfig['max_cost_usd'] = req.maxCostUsd;

  const labels: Record<string, string> = {
    'app.kubernetes.io/name': 'boty-kernel',
    'app.kubernetes.io/managed-by': 'factory-sdk',
    'factory.boty/ticket': sanitizeK8sName(req.ticketId, 63),
    'factory.boty/role': sanitizeK8sName(req.role, 63),
  };

  const trimmedRepo = req.repo?.trim() ?? '';
  const trimmedBranch = req.branch?.trim() ?? '';
  const hasGitWorkspace = trimmedRepo.length > 0 && trimmedBranch.length > 0;
  const baseBranch = req.baseBranch?.trim() || 'main';
  const githubSecretName = req.githubSecretName ?? config.hfSecretName;

  const envVars: K8sEnvVar[] = [
    { name: 'BOTY_TASK', value: req.task },
    { name: 'BOTY_CONFIG', value: JSON.stringify(runConfig) },
    { name: 'BOTY_TICKET_ID', value: req.ticketId },
    { name: 'BOTY_ROLE', value: req.role },
    {
      name: 'HF_TOKEN',
      valueFrom: {
        secretKeyRef: {
          name: config.hfSecretName,
          key: 'HF_TOKEN',
          optional: true,
        },
      },
    },
  ];

  if (hasGitWorkspace) {
    envVars.push(
      { name: 'BOTY_REPO', value: trimmedRepo },
      { name: 'BOTY_BRANCH', value: trimmedBranch },
      { name: 'BOTY_BASE_BRANCH', value: baseBranch },
      {
        name: 'GITHUB_TOKEN',
        valueFrom: {
          secretKeyRef: {
            name: githubSecretName,
            key: 'GITHUB_TOKEN',
            optional: true,
          },
        },
      },
    );
  }

  // Cloud Trace propagation: every pod of a ticket shares ONE trace id.
  // Auth uses Workload Identity (GCE metadata server) — never a key file.
  const traceId = req.traceId?.trim();
  const projectId = config.projectId?.trim() || process.env['GCP_PROJECT_ID']?.trim();
  if (traceId) {
    envVars.push(
      { name: 'BOTY_TRACE_ID', value: traceId },
      { name: 'BOTY_RUN_ID', value: req.runId?.trim() || req.ticketId },
      { name: 'BOTY_TRACE_ENABLED', value: 'true' },
      { name: 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT', value: DEFAULT_TELEMETRY_ENDPOINT },
    );
    if (projectId) {
      envVars.push({ name: 'GCP_PROJECT_ID', value: projectId });
    }
  } else if (projectId) {
    envVars.push({ name: 'GCP_PROJECT_ID', value: projectId });
  }

  if (req.env) {
    for (const [name, value] of Object.entries(req.env)) {
      envVars.push({ name, value });
    }
  }

  const containerScript = hasGitWorkspace
    ? [
        'set -euo pipefail',
        'printf "%s" "$BOTY_TASK" > /sessions/task.md',
        'ASKPASS_SCRIPT=""',
        'cleanup() {',
        '  [ -n "$ASKPASS_SCRIPT" ] && rm -f "$ASKPASS_SCRIPT" || true',
        '  # Kill any stray background child so nothing can hold the pod open.',
        '  kill $(jobs -p) 2>/dev/null || true',
        '}',
        'trap cleanup EXIT',
        'if [ -n "${GITHUB_TOKEN:-}" ]; then',
        '  ASKPASS_SCRIPT="$(mktemp /tmp/git-askpass.XXXXXX)"',
        '  chmod 700 "$ASKPASS_SCRIPT"',
        "  cat <<'EOF' > \"$ASKPASS_SCRIPT\"",
        '#!/bin/sh',
        'case "$1" in',
        '  *Username*) printf \'%s\\n\' "x-access-token" ;;',
        '  *) printf \'%s\\n\' "$GITHUB_TOKEN" ;;',
        'esac',
        'EOF',
        '  export GIT_ASKPASS="$ASKPASS_SCRIPT"',
        '  export GIT_TERMINAL_PROMPT=0',
        'fi',
        'git config --global user.name "boty[bot]"',
        'git config --global user.email "boty@iker.factory"',
        'git config --global --add safe.directory /workspace',
        'git clone "https://github.com/${BOTY_REPO}.git" /workspace',
        'cd /workspace',
        'git fetch origin',
        'if git ls-remote --exit-code --heads origin "$BOTY_BRANCH" >/dev/null 2>&1; then',
        '  git checkout -B "$BOTY_BRANCH" "origin/${BOTY_BRANCH}"',
        'else',
        '  git checkout -b "$BOTY_BRANCH" "origin/${BOTY_BASE_BRANCH}"',
        'fi',
        'boty-kernel run --session /sessions/run --workdir /workspace --config "$BOTY_CONFIG" --task /sessions/task.md',
        'if [ -n "$(git status --porcelain)" ]; then',
        '  git add -A',
        '  git commit -m "boty: ${BOTY_TICKET_ID} (${BOTY_ROLE})"',
        'fi',
        'if [ "$(git rev-list --count "origin/${BOTY_BASE_BRANCH}..HEAD")" -gt 0 ]; then',
        '  git push -u origin "$BOTY_BRANCH"',
        'fi',
        '# Exit explicitly after pushing: a stray child process must never hold',
        '# the pod open once the work is done.',
        'exit 0',
      ].join('\n')
    : 'printf "%s" "$BOTY_TASK" > /sessions/task.md && exec boty-kernel run --session /sessions/run --workdir /workspace --config "$BOTY_CONFIG" --task /sessions/task.md';

  const resources = {
    cpu: config.cpu,
    memory: config.memory,
    'ephemeral-storage': config.ephemeralStorage,
  };

  return {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: {
      name: jobName,
      namespace: config.namespace,
      labels,
    },
    spec: {
      backoffLimit: 0,
      ttlSecondsAfterFinished: config.ttlSecondsAfterFinished,
      activeDeadlineSeconds,
      template: {
        metadata: { labels },
        spec: {
          restartPolicy: 'Never',
          ...(config.serviceAccountName !== undefined
            ? { serviceAccountName: config.serviceAccountName }
            : {}),
          securityContext: {
            runAsNonRoot: true,
            runAsUser: BOTY_NON_ROOT_UID,
            runAsGroup: BOTY_NON_ROOT_UID,
            fsGroup: BOTY_NON_ROOT_UID,
            seccompProfile: { type: 'RuntimeDefault' },
          },
          volumes: [
            { name: 'sessions', emptyDir: {} },
            { name: 'workspace', emptyDir: {} },
            { name: 'tmp', emptyDir: {} },
          ],
          containers: [
            {
              name: 'boty-kernel',
              image: config.image,
              command: ['/bin/bash', '-lc'],
              args: [containerScript],
              env: envVars,
              securityContext: {
                allowPrivilegeEscalation: false,
                readOnlyRootFilesystem: false,
                capabilities: { drop: ['ALL'] },
              },
              resources: {
                requests: { ...resources },
                limits: { ...resources },
              },
              volumeMounts: [
                { name: 'sessions', mountPath: '/sessions' },
                { name: 'workspace', mountPath: '/workspace' },
                { name: 'tmp', mountPath: '/tmp' },
              ],
            },
          ],
        },
      },
    },
  };
}

/** Parse JSONL `KernelEvent` lines emitted by `boty-kernel run` stdout. */
export function parseBotyKernelLogs(logs: string): ParsedBotyLogs {
  const tokens: string[] = [];
  let promptTokens = 0;
  let completionTokens = 0;
  let cachedTokens = 0;
  let usageKnown = false;
  let stopReason: string | undefined;
  let turns: number | undefined;
  let totalCostUsd: number | undefined;
  let hfCostUsd: number | undefined;
  let meterCalls = 0;
  let billedCalls = 0;
  // Cumulative counters from the previous meter line, so each call's own
  // token counts can be derived (the meter reports run totals).
  let prevOutputTokens = 0;
  let prevCachedTokens = 0;
  const callCosts: PodCallCost[] = [];
  const warnings: string[] = [];
  let error: string | undefined;

  for (const rawLine of logs.split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = parsed['type'];
    if (type === 'token_delta' && typeof parsed['delta'] === 'string') {
      tokens.push(parsed['delta']);
    } else if (type === 'meter') {
      let sawTokens = false;
      if (typeof parsed['input_tokens'] === 'number' && Number.isFinite(parsed['input_tokens'])) {
        promptTokens = parsed['input_tokens'];
        sawTokens = true;
      }
      if (typeof parsed['output_tokens'] === 'number' && Number.isFinite(parsed['output_tokens'])) {
        completionTokens = parsed['output_tokens'];
        sawTokens = true;
      }
      if (typeof parsed['cached_tokens'] === 'number' && Number.isFinite(parsed['cached_tokens'])) {
        cachedTokens = parsed['cached_tokens'];
      }
      if (typeof parsed['cost_usd'] === 'number' && Number.isFinite(parsed['cost_usd'])) {
        totalCostUsd = parsed['cost_usd'];
      }
      const callHfCost =
        typeof parsed['hf_cost_usd'] === 'number' && Number.isFinite(parsed['hf_cost_usd'])
          ? parsed['hf_cost_usd']
          : undefined;
      if (sawTokens) {
        usageKnown = true;
        meterCalls += 1;
        // `context_tokens` is this call's prompt size; the output/cached
        // counters are run totals, so diff them against the previous line.
        const callInputTokens =
          typeof parsed['context_tokens'] === 'number' &&
          Number.isFinite(parsed['context_tokens'])
            ? parsed['context_tokens']
            : undefined;
        const callOutputTokens = Math.max(0, completionTokens - prevOutputTokens);
        const callCachedTokens = Math.max(0, cachedTokens - prevCachedTokens);
        prevOutputTokens = completionTokens;
        prevCachedTokens = cachedTokens;
        // Label the cost source PER CALL: a call the router billed is
        // `hf_billed`, a call priced from the table is `computed`.
        callCosts.push({
          costSource: callHfCost !== undefined ? 'hf_billed' : 'computed',
          ...(callHfCost !== undefined ? { hfCostUsd: callHfCost } : {}),
          ...(callInputTokens !== undefined ? { inputTokens: callInputTokens } : {}),
          cachedInputTokens: callCachedTokens,
          outputTokens: callOutputTokens,
        });
      }
      if (callHfCost !== undefined) {
        hfCostUsd = (hfCostUsd ?? 0) + callHfCost;
        billedCalls += 1;
      }
    } else if (type === 'done') {
      if (typeof parsed['stop_reason'] === 'string') stopReason = parsed['stop_reason'];
      if (typeof parsed['turns'] === 'number') turns = parsed['turns'];
      if (typeof parsed['total_cost_usd'] === 'number') totalCostUsd = parsed['total_cost_usd'];
      const doneWarnings = parsed['warnings'];
      if (Array.isArray(doneWarnings)) {
        for (const warning of doneWarnings) {
          if (typeof warning === 'string' && warning.length > 0) warnings.push(warning);
        }
      }
    } else if (type === 'error' && typeof parsed['message'] === 'string') {
      error = parsed['message'];
    }
  }

  const output = tokens.join('').trim() || logs.trim();
  const usage: GkeBotyJobUsage = {
    promptTokens,
    completionTokens,
    ...(cachedTokens > 0 ? { cachedTokens } : {}),
    totalTokens: promptTokens + completionTokens,
  };

  return {
    output,
    usage,
    usageKnown,
    ...(stopReason !== undefined ? { stopReason } : {}),
    ...(turns !== undefined ? { turns } : {}),
    ...(totalCostUsd !== undefined ? { totalCostUsd } : {}),
    // The billed total is only a complete cost for the pod when EVERY model
    // call in it reported a router cost; a partial sum is not a cost source.
    ...(hfCostUsd !== undefined && meterCalls > 0 && billedCalls === meterCalls
      ? { hfCostUsd }
      : {}),
    ...(callCosts.length > 0 ? { callCosts } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

/**
 * Settle a pod's cost PER CALL at max(billed, computed): a call the router
 * billed is charged what the router billed (never less than the price table),
 * and an unbilled call is charged the price table. Returns `undefined` when the
 * per-call token counts are not known, so the caller can fall back to the
 * pod-level totals.
 */
export function podCostFromCallCosts(
  model: string,
  callCosts: PodCallCost[],
): { costUsd: number; costSource: 'hf_billed' | 'computed'; hfCostUsd?: number } | undefined {
  if (callCosts.length === 0) return undefined;
  let total = 0;
  let billedTotal = 0;
  let allBilled = true;
  for (const call of callCosts) {
    if (
      call.inputTokens === undefined ||
      call.outputTokens === undefined ||
      call.cachedInputTokens === undefined
    ) {
      return undefined;
    }
    const computed = priceModelCall(model, {
      inputTokens: call.inputTokens,
      outputTokens: call.outputTokens,
      cachedInputTokens: call.cachedInputTokens,
    });
    const billed = call.hfCostUsd;
    if (billed === undefined) {
      allBilled = false;
      total += computed;
    } else {
      billedTotal += billed;
      total += Math.max(billed, computed);
    }
  }
  return {
    costUsd: total,
    costSource: allBilled ? 'hf_billed' : 'computed',
    ...(allBilled ? { hfCostUsd: billedTotal } : {}),
  };
}

function classifyJobStatus(
  job: K8sJobResponse,
): { state: 'running' | 'succeeded' | 'failed'; reason?: string } {
  const status = job.status;
  if (!status) return { state: 'running' };
  if ((status.succeeded ?? 0) >= 1) return { state: 'succeeded' };
  if ((status.failed ?? 0) >= 1) {
    const failedCond = status.conditions?.find(
      c => c.type === 'Failed' && c.status === 'True',
    );
    const reason = failedCond?.message ?? failedCond?.reason ?? 'Kubernetes Job failed';
    return { state: 'failed', reason };
  }
  const completeCond = status.conditions?.find(
    c => c.type === 'Complete' && c.status === 'True',
  );
  if (completeCond) return { state: 'succeeded' };

  const failedCond = status.conditions?.find(
    c => c.type === 'Failed' && c.status === 'True',
  );
  if (failedCond) {
    return {
      state: 'failed',
      reason: failedCond.message ?? failedCond.reason ?? 'Kubernetes Job failed',
    };
  }
  return { state: 'running' };
}

async function httpsRequestWithCa(
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
  caPem: Buffer,
): Promise<{ ok: boolean; status: number; text: () => Promise<string> }> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      {
        method: init.method,
        headers: init.headers,
        ca: caPem,
      },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          const bodyText = Buffer.concat(chunks).toString('utf-8');
          resolve({
            ok: status >= 200 && status < 300,
            status,
            text: () => Promise.resolve(bodyText),
          });
        });
      },
    );
    req.on('error', reject);
    if (init.body !== undefined) {
      req.write(init.body);
    }
    req.end();
  });
}

export class GkeBotyRunner {
  readonly config: ResolvedGkeBotyConfig;
  private readonly customFetch?: typeof fetch;
  private readonly getAccessToken: () => Promise<string>;
  private resolvedCluster?: { endpoint: string; caCertBase64?: string };

  constructor(config: GkeBotyRunnerConfig = {}) {
    this.config = resolveGkeBotyConfig(config);
    if (config.fetchFn !== undefined) {
      this.customFetch = config.fetchFn;
    }
    this.getAccessToken =
      config.getAccessToken ??
      ((): Promise<string> =>
        defaultGcpAccessTokenProvider(this.customFetch ?? globalThis.fetch));
  }

  /** Resolve GKE cluster endpoint (explicit config or GKE Container API). */
  async resolveCluster(): Promise<{ endpoint: string; caCertBase64?: string }> {
    if (this.resolvedCluster) return this.resolvedCluster;

    if (this.config.clusterEndpoint) {
      const normalized = this.config.clusterEndpoint.startsWith('http')
        ? this.config.clusterEndpoint.replace(/\/+$/, '')
        : `https://${this.config.clusterEndpoint.replace(/\/+$/, '')}`;
      this.resolvedCluster = {
        endpoint: normalized,
        ...(this.config.caCertBase64 !== undefined
          ? { caCertBase64: this.config.caCertBase64 }
          : {}),
      };
      return this.resolvedCluster;
    }

    const token = await this.getAccessToken();
    const fetchFn = this.customFetch ?? globalThis.fetch;
    const url =
      `https://container.googleapis.com/v1/projects/${encodeURIComponent(this.config.projectId)}` +
      `/locations/${encodeURIComponent(this.config.region)}` +
      `/clusters/${encodeURIComponent(this.config.clusterName)}`;

    const resp = await fetchFn(url, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!resp.ok) {
      const body = await resp.text();
      throw new Error(`Failed to describe GKE cluster ${this.config.clusterName} (${resp.status}): ${body}`);
    }
    const cluster = (await resp.json()) as {
      endpoint?: string;
      masterAuth?: { clusterCaCertificate?: string };
    };
    if (!cluster.endpoint) {
      throw new Error(`GKE cluster ${this.config.clusterName} returned no endpoint`);
    }
    const caCert = cluster.masterAuth?.clusterCaCertificate;
    this.resolvedCluster = {
      endpoint: `https://${cluster.endpoint}`,
      ...(caCert !== undefined ? { caCertBase64: caCert } : {}),
    };
    return this.resolvedCluster;
  }

  private async k8sRequest(
    path: string,
    options: { method?: string; body?: unknown } = {},
  ): Promise<{ ok: boolean; status: number; text: () => Promise<string> }> {
    const cluster = await this.resolveCluster();
    const token = await this.getAccessToken();
    const url = `${cluster.endpoint}${path}`;
    const method = options.method ?? 'GET';
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    };
    let bodyStr: string | undefined;
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      bodyStr = JSON.stringify(options.body);
    }

    if (!this.customFetch && cluster.caCertBase64) {
      const caPem = Buffer.from(cluster.caCertBase64, 'base64');
      return httpsRequestWithCa(
        url,
        { method, headers, ...(bodyStr !== undefined ? { body: bodyStr } : {}) },
        caPem,
      );
    }

    const fetchFn = this.customFetch ?? globalThis.fetch;
    const resp = await fetchFn(url, {
      method,
      headers,
      ...(bodyStr !== undefined ? { body: bodyStr } : {}),
    });
    return {
      ok: resp.ok,
      status: resp.status,
      text: () => resp.text(),
    };
  }

  async createJob(manifest: K8sJobManifest): Promise<K8sJobResponse> {
    const ns = encodeURIComponent(manifest.metadata.namespace);
    const resp = await this.k8sRequest(`/apis/batch/v1/namespaces/${ns}/jobs`, {
      method: 'POST',
      body: manifest,
    });
    const text = await resp.text();
    if (!resp.ok) {
      throw new K8sCreateJobError(resp.status, text);
    }
    return JSON.parse(text) as K8sJobResponse;
  }

  async getJob(jobName: string): Promise<K8sJobResponse> {
    const ns = encodeURIComponent(this.config.namespace);
    const name = encodeURIComponent(jobName);
    const resp = await this.k8sRequest(`/apis/batch/v1/namespaces/${ns}/jobs/${name}`);
    const text = await resp.text();
    if (!resp.ok) {
      throw new Error(`Kubernetes get Job '${jobName}' failed (${resp.status}): ${text}`);
    }
    return JSON.parse(text) as K8sJobResponse;
  }

  /**
   * True when the Job is confirmed gone: GET returns 404, or the Job has
   * terminated (succeeded/failed). Used by spend reconcile so a reservation is
   * never settled or released while its pod may still be alive.
   */
  async isJobGone(jobName: string): Promise<boolean> {
    try {
      const job = await this.getJob(jobName);
      const classification = classifyJobStatus(job);
      return classification.state !== 'running';
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return message.includes('(404)');
    }
  }

  async deleteJob(jobName: string): Promise<void> {
    const ns = encodeURIComponent(this.config.namespace);
    const name = encodeURIComponent(jobName);
    const resp = await this.k8sRequest(
      `/apis/batch/v1/namespaces/${ns}/jobs/${name}?propagationPolicy=Background`,
      { method: 'DELETE' },
    );
    if (!resp.ok && resp.status !== 404) {
      const text = await resp.text();
      throw new Error(`Kubernetes delete Job '${jobName}' failed (${resp.status}): ${text}`);
    }
  }

  async getJobPodInfo(jobName: string): Promise<{
    podName?: string;
    exitCode?: number;
    reason?: string;
    message?: string;
  }> {
    const ns = encodeURIComponent(this.config.namespace);
    const selector = encodeURIComponent(`job-name=${jobName}`);
    const resp = await this.k8sRequest(
      `/api/v1/namespaces/${ns}/pods?labelSelector=${selector}`,
    );
    if (!resp.ok) return {};
    const list = JSON.parse(await resp.text()) as K8sPodListResponse;
    const pod = list.items?.[0];
    if (!pod) return {};
    const podName = pod.metadata?.name;
    const terminated = pod.status?.containerStatuses?.[0]?.state?.terminated;
    return {
      ...(podName !== undefined ? { podName } : {}),
      ...(terminated?.exitCode !== undefined ? { exitCode: terminated.exitCode } : {}),
      ...(terminated?.reason !== undefined ? { reason: terminated.reason } : {}),
      ...(terminated?.message !== undefined ? { message: terminated.message } : {}),
    };
  }

  async getPodLogs(podName: string): Promise<string> {
    const ns = encodeURIComponent(this.config.namespace);
    const name = encodeURIComponent(podName);
    const resp = await this.k8sRequest(
      `/api/v1/namespaces/${ns}/pods/${name}/log?container=boty-kernel`,
    );
    if (!resp.ok) return '';
    return resp.text();
  }

  private async readJobPodInfoAndLogs(
    jobName: string,
    timeoutMs?: number,
  ): Promise<{
    podInfo: { podName?: string; exitCode?: number; reason?: string; message?: string };
    logs: string;
  }> {
    const read = async (): Promise<{
      podInfo: { podName?: string; exitCode?: number; reason?: string; message?: string };
      logs: string;
    }> => {
      const podInfo = await this.getJobPodInfo(jobName);
      const logs = podInfo.podName ? await this.getPodLogs(podInfo.podName) : '';
      return { podInfo, logs };
    };

    if (timeoutMs === undefined) {
      try {
        return await read();
      } catch {
        return { podInfo: {}, logs: '' };
      }
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        // This timer is deliberately NOT unref'd: while the log read is in
        // flight it may be the only handle keeping the event loop alive, and
        // unref'ing it lets the runner exit mid-await. It is always cleared in
        // the `finally` below (resolve, reject and throw paths alike).
        timer = setTimeout(
          () => reject(new Error(`Timed out reading logs for GKE Job '${jobName}' after ${timeoutMs}ms`)),
          timeoutMs,
        );
      });
      return await Promise.race([read(), timeoutPromise]);
    } catch {
      return { podInfo: {}, logs: '' };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /**
   * Sleep for `ms`, returning `false` immediately when `signal` aborts so the
   * poll loop never leaves a timer open after a timeout.
   *
   * The timer is deliberately NOT unref'd: while the runner is waiting for a
   * pod this sleep may be the only handle keeping the event loop alive, and
   * unref'ing it lets the process exit mid-await (the early-exit regression).
   * It is always cleared: on abort by `onAbort`, and on completion by the
   * timeout callback itself (which also removes the abort listener).
   */
  private sleepOrAbort(ms: number, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted === true) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let handle: ReturnType<typeof setTimeout> | undefined;
      const onAbort = (): void => {
        if (handle !== undefined) clearTimeout(handle);
        handle = undefined;
        resolve(false);
      };
      handle = setTimeout(() => {
        handle = undefined;
        signal?.removeEventListener('abort', onAbort);
        resolve(true);
      }, ms);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /**
   * Delete the Job and confirm it is really gone: a successful DELETE, or a
   * follow-up GET that returns 404. Returns `'k8s_delete_failed'` when the
   * DELETE failed and the Job is still visible, and `'job_cleanup_unconfirmed'`
   * when the follow-up GET failed for any other reason. Never throws.
   */
  private async deleteJobAndConfirmGone(jobName: string): Promise<JobCleanupState> {
    try {
      await this.deleteJob(jobName);
      return 'gone';
    } catch {
      // Fall through: confirm via GET that the Job no longer exists.
    }
    try {
      await this.getJob(jobName);
      return 'k8s_delete_failed';
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return message.includes('(404)') ? 'gone' : 'job_cleanup_unconfirmed';
    }
  }

  /**
   * After an ambiguous create error, make sure the Job is gone: delete it by
   * name, and if the delete itself fails, confirm via GET that it does not
   * exist (404). Never throws — the caller keeps the reservation either way.
   */
  private async cleanupAmbiguousCreate(jobName: string): Promise<void> {
    try {
      await this.deleteJob(jobName);
      return;
    } catch {
      // Fall through: confirm the Job does not exist.
    }
    try {
      await this.getJob(jobName);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes('(404)')) return;
    }
  }

  /**
   * Launch an isolated headless `boty-kernel run` Job on GKE Autopilot, wait
   * for completion (or clean up on timeout), and return exit status + summary.
   */
  async runJob(req: GkeBotyJobRequest): Promise<GkeBotyJobResult> {
    const suffix = randomBytes(3).toString('hex');
    const prefix = sanitizeK8sName(`boty-${req.ticketId}-${req.role}`, 56);
    const jobName = `${prefix}-${suffix}`;
    const manifest = buildBotyJobManifest(jobName, req, this.config);

    try {
      await this.createJob(manifest);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Only 400/401/403/404/422 prove the Job was never created.
      if (err instanceof K8sCreateJobError && err.definiteFailure) throw err;
      // 5xx, 409, timeouts and network errors are ambiguous: the Job may exist
      // and may already be spending. Keep the full reservation, then delete the
      // Job by name — or confirm it does not exist.
      await this.cleanupAmbiguousCreate(jobName);
      throw new RuntimeCallError(message, {
        usageUnknown: true,
        usageUnknownReason: 'k8s_create_error_ambiguous',
        cause: err,
      });
    }

    const timeoutMs = req.timeoutMs ?? this.config.defaultTimeoutMs;
    const deadline = Date.now() + timeoutMs;
    const signal = req.signal;

    let finalState: 'succeeded' | 'failed' | 'timed_out' = 'timed_out';
    let failureReason: string | undefined;
    let aborted = false;

    try {
      while (Date.now() < deadline) {
        if (signal?.aborted === true) {
          aborted = true;
          break;
        }
        const job = await this.getJob(jobName);
        const classification = classifyJobStatus(job);
        if (classification.state === 'succeeded') {
          finalState = 'succeeded';
          break;
        }
        if (classification.state === 'failed') {
          finalState = 'failed';
          failureReason = classification.reason;
          break;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const slept = await this.sleepOrAbort(
          Math.min(this.config.pollIntervalMs, remaining),
          signal,
        );
        if (!slept) {
          aborted = true;
          break;
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // The Job was created and may have spent money: usage is unknown, so the
      // reservation must stay counted, and the Job must be deleted.
      await this.deleteJob(jobName).catch(() => undefined);
      throw new RuntimeCallError(message, {
        usageUnknown: true,
        usageUnknownReason: 'k8s_poll_error',
        cause: err,
      });
    }

    if (finalState === 'timed_out') {
      // Timed out or aborted: read whatever the pod logged, parse its meter
      // usage, then delete the Job so nothing is left running or polling.
      let logs = '';
      let parsed: ParsedBotyLogs = {
        output: '',
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        usageKnown: false,
      };
      let cleanup: JobCleanupState;
      try {
        const fetched = await this.readJobPodInfoAndLogs(jobName, this.config.logReadTimeoutMs);
        logs = fetched.logs;
        parsed = parseBotyKernelLogs(logs);
      } finally {
        cleanup = await this.deleteJobAndConfirmGone(jobName);
      }
      // Partial usage may only be settled once the Job is CONFIRMED gone: a
      // pod that is still alive keeps spending, so settling to the partial
      // meter would under-count real spend.
      const jobGone = cleanup === 'gone';
      const usageKnown = jobGone && parsed.usageKnown;
      // When the caller aborted us on its own DAG node budget, report THAT
      // real budget (ms) instead of this runner's default timeout.
      const abortBudgetMs = abortBudgetMsOf(signal);
      const reportedTimeoutMs = aborted && abortBudgetMs !== undefined ? abortBudgetMs : timeoutMs;
      const reason = aborted
        ? `GKE Job '${jobName}' was aborted after ${reportedTimeoutMs}ms`
        : `GKE Job '${jobName}' timed out after ${reportedTimeoutMs}ms`;
      const cleanupNote = jobGone
        ? ' and was cleaned up'
        : ` and could NOT be confirmed gone (${cleanup}): the pod may still be running`;
      return {
        jobName,
        namespace: this.config.namespace,
        status: 'timed_out',
        output: parsed.output,
        logs,
        usage: parsed.usage,
        usageKnown,
        ...(usageKnown ? {} : { usageUnknownReason: jobGone ? 'job_cleanup_unconfirmed' : cleanup }),
        ...(parsed.stopReason !== undefined ? { stopReason: parsed.stopReason } : {}),
        ...(parsed.turns !== undefined ? { turns: parsed.turns } : {}),
        ...(parsed.totalCostUsd !== undefined ? { totalCostUsd: parsed.totalCostUsd } : {}),
        ...(parsed.hfCostUsd !== undefined ? { hfCostUsd: parsed.hfCostUsd } : {}),
        ...(parsed.callCosts !== undefined ? { callCosts: parsed.callCosts } : {}),
        ...(parsed.warnings !== undefined ? { warnings: parsed.warnings } : {}),
        error: `${reason}${cleanupNote}`,
      };
    }

    const { podInfo, logs } = await this.readJobPodInfoAndLogs(jobName);
    const parsed = parseBotyKernelLogs(logs);

    const exitCode =
      podInfo.exitCode ?? (finalState === 'succeeded' ? 0 : 1);

    const error =
      finalState === 'failed'
        ? parsed.error ??
          podInfo.message ??
          podInfo.reason ??
          failureReason ??
          `GKE Job '${jobName}' failed with exit code ${exitCode}`
        : parsed.error;

    return {
      jobName,
      namespace: this.config.namespace,
      status: finalState,
      exitCode,
      output: parsed.output,
      logs,
      usage: parsed.usage,
      usageKnown: parsed.usageKnown,
      ...(parsed.stopReason !== undefined ? { stopReason: parsed.stopReason } : {}),
      ...(parsed.turns !== undefined ? { turns: parsed.turns } : {}),
      ...(parsed.totalCostUsd !== undefined ? { totalCostUsd: parsed.totalCostUsd } : {}),
      ...(parsed.hfCostUsd !== undefined ? { hfCostUsd: parsed.hfCostUsd } : {}),
      ...(parsed.callCosts !== undefined ? { callCosts: parsed.callCosts } : {}),
      ...(parsed.warnings !== undefined ? { warnings: parsed.warnings } : {}),
      ...(error !== undefined ? { error } : {}),
    };
  }
}

export interface GkeBotyRuntimeOptions {
  runner: GkeBotyRunner;
  ticketId: string;
  role: string;
  model: string;
  /** 32-char lowercase hex trace id shared by every pod of the ticket run. */
  traceId?: string;
  /** Run id recorded on the pod (defaults to the ticket id). */
  runId?: string;
  providerSuffix?: string;
  baseUrl?: string;
  timeoutMs?: number;
  repo?: string;
  branch?: string;
  baseBranch?: string;
  githubSecretName?: string;
  /** Spend guard used to reserve the pod's cost limit up front. */
  guard?: HfSpendGuard;
  /** Per-pod cost ceiling (default $0.25, further limited by what's left). */
  podMaxCostUsd?: number;
}

/**
 * Runtime adapter that executes each DAG node inside an isolated GKE Autopilot
 * `boty-kernel run` Job pod, so DagExecutor can run unchanged.
 */
export class GkeBotyRuntime implements Runtime {
  private readonly runner: GkeBotyRunner;
  private readonly ticketId: string;
  private readonly role: string;
  private readonly model: string;
  private readonly providerSuffix: string;
  private readonly baseUrl?: string;
  private readonly timeoutMs?: number;
  private readonly repo?: string;
  private readonly branch?: string;
  private readonly baseBranch?: string;
  private readonly githubSecretName?: string;
  private readonly traceId?: string;
  private readonly runId?: string;
  private readonly guard?: HfSpendGuard;
  private readonly podMaxCostUsd: number;

  constructor(options: GkeBotyRuntimeOptions) {
    this.runner = options.runner;
    this.ticketId = options.ticketId;
    this.role = options.role;
    this.model = options.model;
    this.providerSuffix = options.providerSuffix ?? '';
    if (options.baseUrl !== undefined) this.baseUrl = options.baseUrl;
    if (options.timeoutMs !== undefined) this.timeoutMs = options.timeoutMs;
    if (options.repo !== undefined) this.repo = options.repo;
    if (options.branch !== undefined) this.branch = options.branch;
    if (options.baseBranch !== undefined) this.baseBranch = options.baseBranch;
    if (options.githubSecretName !== undefined) {
      this.githubSecretName = options.githubSecretName;
    }
    if (options.traceId !== undefined) this.traceId = options.traceId;
    if (options.runId !== undefined) this.runId = options.runId;
    if (options.guard !== undefined) this.guard = options.guard;
    this.podMaxCostUsd = options.podMaxCostUsd ?? DEFAULT_POD_MAX_COST_USD;
  }

  getName(): string {
    return 'gke-boty';
  }

  getModel(): string {
    return this.model;
  }

  async complete(request: CompletionRequest): Promise<CompletionResponse> {
    const task = request.messages.map(m => m.content).join('\n\n');
    const modelWithProvider =
      this.providerSuffix && !this.model.endsWith(this.providerSuffix)
        ? this.model + this.providerSuffix
        : this.model;
    const runId = this.runId ?? this.ticketId;
    const callId =
      request.callId ?? `${runId}:${this.role}:1:${randomBytes(16).toString('hex')}`;

    // Reserve the pod's cost limit up front, BEFORE the pod starts:
    // maxCostUsd = min($0.25, what's left under the monthly HF cap).
    let maxCostUsd = this.podMaxCostUsd;
    if (this.guard) {
      const decision = await this.guard.reservePodCap({
        callId,
        runId,
        model: this.model,
        podCapUsd: this.podMaxCostUsd,
      });
      if (!decision.allowed) {
        throw new RuntimeCallError(
          `Refusing to start GKE pod for ${callId}: monthly HF cap reached ` +
            `(monthToDateUsd=${decision.monthToDateUsd}, capUsd=${decision.capUsd})`,
        );
      }
      maxCostUsd = decision.maxCostUsd;
    }

    let result: GkeBotyJobResult;
    try {
      result = await this.runner.runJob({
        ticketId: this.ticketId,
        role: this.role,
        task,
        model: modelWithProvider,
        maxCostUsd,
        ...(this.baseUrl !== undefined ? { baseUrl: this.baseUrl } : {}),
        ...(this.timeoutMs !== undefined ? { timeoutMs: this.timeoutMs } : {}),
        ...(this.repo !== undefined ? { repo: this.repo } : {}),
        ...(this.branch !== undefined ? { branch: this.branch } : {}),
        ...(this.baseBranch !== undefined ? { baseBranch: this.baseBranch } : {}),
        ...(this.githubSecretName !== undefined
          ? { githubSecretName: this.githubSecretName }
          : {}),
        ...(this.traceId !== undefined ? { traceId: this.traceId } : {}),
        ...(this.runId !== undefined ? { runId: this.runId } : {}),
        ...(request.signal !== undefined ? { signal: request.signal } : {}),
      });
    } catch (err) {
      if (this.guard) {
        if (err instanceof RuntimeCallError && err.usageUnknown) {
          // The pod may have run and spent money: keep the full reservation.
          await this.guard
            .markCallUsageUnknown(callId, err.usageUnknownReason ?? 'gke_job_usage_unknown')
            .catch(() => undefined);
        } else {
          // The pod never ran (e.g. Kubernetes rejected the Job): release the hold.
          await this.guard.releaseCall(callId).catch(() => undefined);
        }
      }
      throw err;
    }

    // Settle actual cost and release the unused reservation, on success AND failure.
    let settledCostUsd: number | undefined;
    let settledCostSource: 'hf_billed' | 'computed' | undefined;
    if (result.warnings !== undefined && result.warnings.length > 0) {
      // Surface kernel-side warnings (e.g. a failed OTLP export) instead of
      // swallowing them: they are a run-level signal, not a pod failure.
      console.error(JSON.stringify({
        type: 'gke_pod_warnings',
        jobName: result.jobName,
        role: this.role,
        warnings: result.warnings,
      }));
    }
    if (this.guard) {
      if (result.usageKnown) {
        // Mixed pods settle PER CALL at max(billed, computed); when the
        // per-call token counts are unknown, fall back to the pod totals.
        const perCall =
          result.callCosts !== undefined
            ? podCostFromCallCosts(this.model, result.callCosts)
            : undefined;
        const actualCostUsd =
          perCall?.costUsd ??
          result.hfCostUsd ??
          priceModelCall(this.model, {
            inputTokens: result.usage.promptTokens,
            outputTokens: result.usage.completionTokens,
            cachedInputTokens: result.usage.cachedTokens ?? 0,
          });
        const costSource =
          perCall?.costSource ?? (result.hfCostUsd !== undefined ? 'hf_billed' : 'computed');
        const hfCostUsd = perCall !== undefined ? perCall.hfCostUsd : result.hfCostUsd;
        settledCostUsd = actualCostUsd;
        settledCostSource = costSource;
        await this.guard
          .settlePodCall({
            callId,
            costUsd: actualCostUsd,
            costSource,
            ...(hfCostUsd !== undefined ? { hfCostUsd } : {}),
            ...(result.callCosts !== undefined ? { callCosts: result.callCosts } : {}),
          })
          .catch(() => undefined);
      } else {
        await this.guard
          .markCallUsageUnknown(
            callId,
            result.usageUnknownReason ?? `gke_job_${result.status}_without_meter`,
          )
          .catch(() => undefined);
      }
    }

    if (result.status !== 'succeeded') {
      const message =
        result.error ?? `GKE boty job '${result.jobName}' ended with status ${result.status}`;
      if (result.usageKnown) {
        // Keep the failed pod's HF cost so the final settlement still sees it.
        throw new RuntimeCallError(message, {
          usage: {
            ...result.usage,
            ...(result.hfCostUsd !== undefined ? { hfCostUsd: result.hfCostUsd } : {}),
            ...(settledCostUsd !== undefined ? { costUsd: settledCostUsd } : {}),
            ...(settledCostSource !== undefined ? { costSource: settledCostSource } : {}),
          },
        });
      }
      throw new RuntimeCallError(message, {
        usageUnknown: true,
        usageUnknownReason: `gke_job_${result.status}_without_meter`,
      });
    }

    return {
      content: result.output,
      usage: {
        ...result.usage,
        ...(result.hfCostUsd !== undefined ? { hfCostUsd: result.hfCostUsd } : {}),
        ...(settledCostUsd !== undefined ? { costUsd: settledCostUsd } : {}),
        ...(settledCostSource !== undefined ? { costSource: settledCostSource } : {}),
      },
    };
  }

  async streamComplete(
    request: CompletionRequest,
    onEvent: (event: StreamEvent) => void,
  ): Promise<CompletionResponse> {
    const response = await this.complete(request);
    if (response.content.length > 0) {
      onEvent({
        type: 'token',
        timestamp: Date.now(),
        data: { token: response.content, index: 0 },
      });
    }
    onEvent({
      type: 'usage',
      timestamp: Date.now(),
      data: response.usage,
    });
    return response;
  }
}
