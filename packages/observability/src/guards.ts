import type { Alert, QueueItem } from './contracts.js';

export interface GuardConfig {
  killSwitch: boolean;
  maxHops?: number;
  dedupeWindowMs: number;
  monthlyBudgetUsd?: number;
  estCostUsd: number;
}

export interface GuardState {
  now: number;
  spentThisMonthUsd: number;
  queued: readonly QueueItem[];
}

export type Admission =
  | { admitted: true; item: QueueItem }
  | { admitted: false; reason: 'kill_switch' | 'hop_limit' | 'duplicate' | 'budget' };

export function admitAlert(alert: Alert, state: GuardState, config: GuardConfig): Admission {
  const { killSwitch, maxHops = 3, dedupeWindowMs, monthlyBudgetUsd = 100, estCostUsd } = config;
  if (killSwitch) return { admitted: false, reason: 'kill_switch' };
  if (alert.hop >= maxHops) return { admitted: false, reason: 'hop_limit' };

  const duplicate = state.queued.some((item) => {
    const age = state.now - Date.parse(item.createdAt);
    return item.fingerprint === alert.fingerprint && age >= 0 && age < dedupeWindowMs;
  });
  if (duplicate) return { admitted: false, reason: 'duplicate' };

  const queuedCost = state.queued.reduce((sum, item) => sum + item.estCostUsd, 0);
  if (state.spentThisMonthUsd + queuedCost + estCostUsd > monthlyBudgetUsd) {
    return { admitted: false, reason: 'budget' };
  }

  const revert = alert.kind === 'regression' ? alert.revertOf : undefined;
  return {
    admitted: true,
    item: {
      id: JSON.stringify([alert.id, state.now]),
      source: revert ? 'revert' : 'alert',
      repo: revert?.repo ?? '',
      title: revert ? `Revert ${revert.prUrl}` : alert.message,
      body: revert
        ? `Revert ${revert.prUrl} at merge SHA ${revert.mergeSha}. The revert must pass the same DAG validator, checks, and reviewer gate without bypass.`
        : alert.message,
      hop: alert.hop + 1,
      parentId: alert.id,
      fingerprint: alert.fingerprint,
      estCostUsd,
      createdAt: new Date(state.now).toISOString(),
    },
  };
}
