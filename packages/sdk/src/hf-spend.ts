/**
 * Hugging Face monthly spend guard.
 * Month-to-date cost lives in the spend ledger (Firestore in production).
 * A call is refused when month-to-date plus its estimate would pass the cap.
 */

import type { BoardEvent, EventSink } from './storage.js';
import {
  DEFAULT_HF_MONTHLY_CAP_USD,
  HF_PRICES,
  type TokenCounts,
} from './hf-prices.js';
import { DocumentSpendLedger, type CallCostLabel, type CostSource, type ReconcileResult, type UnknownReservation } from './spend-ledger.js';

/** Hard ceiling for a single GKE pod's model spend. */
export const DEFAULT_POD_MAX_COST_USD = 0.25;

export interface PricedCall {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
}

export function utcMonthId(date: Date): string {
  const year = date.getUTCFullYear().toString();
  const month = (date.getUTCMonth() + 1).toString().padStart(2, '0');
  return `${year}-${month}`;
}

/** The UTC month before `date`'s month (`2027-01` -> `2026-12`). */
export function previousUtcMonthId(date: Date): string {
  const prev = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - 1, 1));
  return utcMonthId(prev);
}

export function readHfMonthlyCapUsd(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env['HF_MONTHLY_CAP_USD'];
  if (raw === undefined || raw.trim() === '') return DEFAULT_HF_MONTHLY_CAP_USD;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error('HF_MONTHLY_CAP_USD must be a finite number greater than 0');
  }
  return value;
}

function assertTokens(tokens: TokenCounts): void {
  const fields: Array<[string, number]> = [
    ['inputTokens', tokens.inputTokens],
    ['outputTokens', tokens.outputTokens],
    ['cachedInputTokens', tokens.cachedInputTokens],
  ];
  for (const [name, value] of fields) {
    if (!Number.isInteger(value) || value < 0) {
      throw new Error(`${name} must be a non-negative integer`);
    }
  }
  if (tokens.cachedInputTokens > tokens.inputTokens) {
    throw new Error('cachedInputTokens cannot exceed inputTokens');
  }
}

export function priceModelCall(model: string, tokens: TokenCounts): number {
  assertTokens(tokens);
  const price = HF_PRICES.models[model];
  if (price === undefined) {
    throw new Error(`No pinned HF price for model ${model}`);
  }
  const uncached = tokens.inputTokens - tokens.cachedInputTokens;
  const cost = (uncached / 1_000_000) * price.inputPerMillion
    + (tokens.cachedInputTokens / 1_000_000) * price.cachedInputPerMillion
    + (tokens.outputTokens / 1_000_000) * price.outputPerMillion;
  if (!Number.isFinite(cost) || cost < 0) {
    throw new Error(`Invalid cost for model ${model}`);
  }
  return cost;
}

/** True when month-to-date plus the next estimate would pass the cap. Equal to the cap is still allowed. */
export function wouldPassCap(monthToDateUsd: number, estimateUsd: number, capUsd: number): boolean {
  return monthToDateUsd + estimateUsd > capUsd;
}

export type SpendDecision =
  | {
      allowed: true;
      month: string;
      monthToDateUsd: number;
      estimateUsd: number;
      capUsd: number;
    }
  | {
      allowed: false;
      reason: 'budget_exceeded';
      month: string;
      monthToDateUsd: number;
      estimateUsd: number;
      capUsd: number;
    };

export interface ModelCallEventData {
  nodeId?: string;
  model: string;
  callId: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  /** USD cost for this call (EventSink / UI convention). */
  usd: number;
  /** Cost reported by the HF router, when present, next to the computed cost. */
  hfCostUsd?: number;
  /** Where `usd` came from: the router bill or the price table. */
  costSource: CostSource;
  /** cached input tokens / total input tokens for this call. */
  cacheHitRate: number;
}

export type PodCapDecision =
  | {
      allowed: true;
      month: string;
      /** min(podCapUsd, what's left under the monthly cap). */
      maxCostUsd: number;
      monthToDateUsd: number;
      capUsd: number;
    }
  | {
      allowed: false;
      reason: 'budget_exceeded';
      month: string;
      monthToDateUsd: number;
      capUsd: number;
    };

export interface ModelCallEvent extends BoardEvent {
  kind: 'model_call';
  nodeId?: string;
  /** Nested payload written to runs/{runId}/events — includes nodeId, model, tokens, usd. */
  data: ModelCallEventData;
}

export interface RunDoneEvent extends BoardEvent {
  kind: 'run_done';
  reason: 'budget_exceeded';
  monthToDateUsd: number;
  estimateUsd: number;
  capUsd: number;
}

export interface HfSpendGuardOptions {
  capUsd?: number;
  now?: () => Date;
  events?: EventSink;
}

function assertCallId(callId: string): void {
  if (callId.length === 0 || callId.includes('/')) {
    throw new Error('callId must be a non-empty id without slashes');
  }
}

export class HfSpendGuard {
  readonly capUsd: number;
  private readonly now: () => Date;
  private readonly events: EventSink | undefined;

  constructor(
    private readonly ledger: DocumentSpendLedger,
    options: HfSpendGuardOptions = {},
  ) {
    this.capUsd = options.capUsd ?? readHfMonthlyCapUsd();
    if (!Number.isFinite(this.capUsd) || this.capUsd <= 0) {
      throw new Error('HF monthly cap must be a finite number greater than 0');
    }
    this.now = options.now ?? ((): Date => new Date());
    this.events = options.events;
  }

  defaultTokens(): TokenCounts {
    return { ...HF_PRICES.defaultNextCall };
  }

  /**
   * Reserve this ticket's next-call estimate on spend/{YYYY-MM} inside one transaction.
   * A second admission that would pass the cap is denied and writes nothing.
   */
  async admit(ticketId: string, call: PricedCall): Promise<SpendDecision> {
    return this.beginCall({
      callId: `admit:${ticketId}`,
      runId: ticketId,
      model: call.model,
      inputTokens: call.inputTokens,
      outputTokens: call.outputTokens,
      cachedInputTokens: call.cachedInputTokens,
    });
  }

  async decide(call: PricedCall): Promise<SpendDecision> {
    const estimateUsd = priceModelCall(call.model, call);
    const month = utcMonthId(this.now());
    const monthToDateUsd = await this.ledger.monthTotal(month);
    const base = { month, monthToDateUsd, estimateUsd, capUsd: this.capUsd };
    if (wouldPassCap(monthToDateUsd, estimateUsd, this.capUsd)) {
      return { allowed: false, reason: 'budget_exceeded', ...base };
    }
    return { allowed: true, ...base };
  }

  /**
   * Hold the next call's estimate against the month total.
   * A second begin with the same callId does not reserve twice.
   */
  async beginCall(input: { callId: string; runId: string } & PricedCall): Promise<SpendDecision> {
    assertCallId(input.callId);
    const estimateUsd = priceModelCall(input.model, input);
    const month = utcMonthId(this.now());
    const ts = this.now().toISOString();
    const reserved = await this.ledger.reserveWithinCap({
      month,
      callId: input.callId,
      estimateUsd,
      capUsd: this.capUsd,
      updatedAt: ts,
      model: input.model,
      runId: input.runId,
    });
    if (!reserved.ok) {
      return {
        allowed: false,
        reason: 'budget_exceeded',
        month,
        monthToDateUsd: reserved.totalUsd,
        estimateUsd,
        capUsd: this.capUsd,
      };
    }
    const monthToDateBefore = reserved.totalUsd - reserved.reservedUsd;
    return {
      allowed: true,
      month,
      monthToDateUsd: monthToDateBefore,
      estimateUsd,
      capUsd: this.capUsd,
    };
  }

  /**
   * Reserve a pod's cost limit up front: min(podCapUsd, what's left under the
   * monthly cap), where "what's left" = cap - month-to-date - outstanding
   * reservations. Denied when nothing is left.
   */
  async reservePodCap(input: {
    callId: string;
    runId: string;
    model: string;
    podCapUsd?: number;
  }): Promise<PodCapDecision> {
    assertCallId(input.callId);
    const podCapUsd = input.podCapUsd ?? DEFAULT_POD_MAX_COST_USD;
    if (!Number.isFinite(podCapUsd) || podCapUsd <= 0) {
      throw new Error('pod max cost must be a finite number greater than 0');
    }
    const month = utcMonthId(this.now());
    const ts = this.now().toISOString();
    const reserved = await this.ledger.reservePodCap({
      month,
      callId: input.callId,
      capUsd: this.capUsd,
      podCapUsd,
      updatedAt: ts,
      model: input.model,
      runId: input.runId,
    });
    if (!reserved.ok) {
      return {
        allowed: false,
        reason: 'budget_exceeded',
        month,
        monthToDateUsd: reserved.totalUsd,
        capUsd: this.capUsd,
      };
    }
    return {
      allowed: true,
      month,
      maxCostUsd: reserved.maxCostUsd,
      monthToDateUsd: reserved.totalUsd - reserved.reservedUsd,
      capUsd: this.capUsd,
    };
  }

  async finishCall(input: {
    callId: string;
    runId: string;
    seq: number;
    nodeId?: string;
    /** Cost reported by the HF router, when present. */
    hfCostUsd?: number;
    /** Cost already settled per call by the runtime, when known. */
    costUsd?: number;
    /** Where `costUsd` came from, when the runtime settled it. */
    costSource?: CostSource;
  } & PricedCall): Promise<{ costUsd: number; monthToDateUsd: number; duplicate: boolean; event: ModelCallEvent }> {
    assertCallId(input.callId);
    // A cost the runtime already settled per call wins; then a router-reported
    // cost; only then fall back to the price table.
    const costUsd = input.costUsd ?? input.hfCostUsd ?? priceModelCall(input.model, input);
    // A router-reported cost is `hf_billed`; a price-table cost is `computed`.
    const costSource: CostSource =
      input.costSource ?? (input.hfCostUsd !== undefined ? 'hf_billed' : 'computed');
    const month = utcMonthId(this.now());
    const ts = this.now().toISOString();
    const settled = await this.ledger.settle({
      month,
      callId: input.callId,
      costUsd,
      costSource,
      updatedAt: ts,
      inputTokens: input.inputTokens,
      outputTokens: input.outputTokens,
      cachedInputTokens: input.cachedInputTokens,
      ...(input.hfCostUsd !== undefined ? { hfCostUsd: input.hfCostUsd } : {}),
    });
    const cacheHitRate =
      input.inputTokens === 0 ? 0 : input.cachedInputTokens / input.inputTokens;
    const data: ModelCallEventData = {
      ...(input.nodeId !== undefined ? { nodeId: input.nodeId } : {}),
      model: input.model,
      callId: input.callId,
      inputTokens: input.inputTokens,
      outputTokens: input.outputTokens,
      cachedInputTokens: input.cachedInputTokens,
      usd: settled.costUsd,
      ...(input.hfCostUsd !== undefined ? { hfCostUsd: input.hfCostUsd } : {}),
      costSource,
      cacheHitRate,
    };
    const event: ModelCallEvent = {
      runId: input.runId,
      seq: input.seq,
      ts,
      kind: 'model_call',
      ...(input.nodeId !== undefined ? { nodeId: input.nodeId } : {}),
      data,
    };
    if (!settled.duplicate) {
      await this.append(event);
    }
    return { costUsd: settled.costUsd, monthToDateUsd: settled.totalUsd, duplicate: settled.duplicate, event };
  }

  /**
   * Settle a pod's actual cost against its up-front reservation and release
   * the unused part (used when a GKE pod finishes, including on failure).
   */
  async settlePodCall(input: {
    callId: string;
    costUsd: number;
    /** Defaults to `computed`: a pod's cost is tokens times the price table. */
    costSource?: CostSource;
    /** Cost reported by the HF router, when present. */
    hfCostUsd?: number;
    /** Per-call cost source labels for the pod, when known. */
    callCosts?: CallCostLabel[];
  }): Promise<void> {
    assertCallId(input.callId);
    const month = utcMonthId(this.now());
    await this.ledger.settleReservation({
      month,
      callId: input.callId,
      costUsd: input.costUsd,
      costSource: input.costSource ?? 'computed',
      ...(input.hfCostUsd !== undefined ? { hfCostUsd: input.hfCostUsd } : {}),
      ...(input.callCosts !== undefined ? { callCosts: input.callCosts } : {}),
      updatedAt: this.now().toISOString(),
    });
  }

  async releaseCall(callId: string): Promise<void> {
    assertCallId(callId);
    const month = utcMonthId(this.now());
    await this.ledger.release(month, callId, this.now().toISOString());
  }

  async markCallUsageUnknown(callId: string, reason?: string): Promise<void> {
    assertCallId(callId);
    const month = utcMonthId(this.now());
    await this.ledger.markUsageUnknown(month, callId, this.now().toISOString(), reason);
  }

  /**
   * Reconcile reservations left `usageUnknown` (e.g. a timed-out DAG node) so
   * they are never held against the monthly cap forever: settle them when a
   * usage/cost resolver knows the real cost, otherwise release them once the
   * reservation is at least `maxAgeMs` old (never less than
   * `MIN_RECONCILE_AGE_MS`, 20 minutes) AND the Job is confirmed gone.
   *
   * A closed month is NOT by itself a reason to release.
   */
  async reconcileUnknownReservations(input: {
    /** Month to reconcile; defaults to the current month. */
    month?: string;
    /**
     * Calls at least this old may be released. Defaults to
     * `MIN_RECONCILE_AGE_MS`; anything smaller is rejected.
     */
    maxAgeMs?: number;
    /** Explicit call ids to inspect; defaults to enumerating the month. */
    callIds?: string[];
    /** Optional usage/cost resolver (trace, ledger or pod logs). */
    resolveCostUsd?: (
      call: UnknownReservation,
    ) => Promise<number | undefined> | number | undefined;
    /**
     * Confirms the K8s Job behind a reservation is really gone. Required:
     * while it returns false nothing is settled or released.
     */
    isJobGone: (call: UnknownReservation) => Promise<boolean> | boolean;
  }): Promise<ReconcileResult> {
    const now = this.now();
    const month = input.month ?? utcMonthId(now);
    return this.ledger.reconcileUnknownReservations({
      month,
      currentMonth: utcMonthId(now),
      now,
      ...(input.maxAgeMs !== undefined ? { maxAgeMs: input.maxAgeMs } : {}),
      ...(input.callIds !== undefined ? { callIds: input.callIds } : {}),
      ...(input.resolveCostUsd !== undefined ? { resolveCostUsd: input.resolveCostUsd } : {}),
      isJobGone: input.isJobGone,
      updatedAt: now.toISOString(),
    });
  }

  async emitRunDone(input: {
    runId: string;
    seq: number;
    monthToDateUsd: number;
    estimateUsd: number;
    capUsd: number;
  }): Promise<RunDoneEvent> {
    const event: RunDoneEvent = {
      runId: input.runId,
      seq: input.seq,
      ts: this.now().toISOString(),
      kind: 'run_done',
      reason: 'budget_exceeded',
      monthToDateUsd: input.monthToDateUsd,
      estimateUsd: input.estimateUsd,
      capUsd: input.capUsd,
    };
    await this.append(event);
    return event;
  }

  private async append(event: BoardEvent): Promise<void> {
    if (this.events) await this.events.append(event);
  }
}
