import type { Alert } from './contracts.js';
import type { FactoryMetrics } from './metrics.js';

export interface AlertThresholds {
  minPassRate: number;
  maxFailuresOfType: number;
  monthlyBudgetUsd: number;
  spentThisMonthUsd: number;
}

export interface AlertContext {
  sourceRunId: string;
  hop: number;
}

function makeAlert(
  kind: Alert['kind'],
  subject: string,
  severity: Alert['severity'],
  message: string,
  ctx: AlertContext,
): Alert {
  const fingerprint = `${kind}:${subject}`;
  return {
    id: JSON.stringify([ctx.sourceRunId, ctx.hop, fingerprint]),
    kind,
    severity,
    fingerprint,
    sourceRunId: ctx.sourceRunId,
    hop: ctx.hop,
    message,
  };
}

export function detectAlerts(
  current: FactoryMetrics,
  thresholds: AlertThresholds,
  ctx: AlertContext,
): Alert[] {
  const alerts: Alert[] = [];
  if (current.finishedRuns > 0 && current.passRate < thresholds.minPassRate) {
    alerts.push(makeAlert('pass_rate_drop', 'factory', 'warn',
      `Pass rate ${current.passRate} is below ${thresholds.minPassRate}.`, ctx));
  }
  for (const type of Object.keys(current.failureTypes).sort()) {
    const count = current.failureTypes[type] ?? 0;
    if (count > thresholds.maxFailuresOfType) {
      alerts.push(makeAlert('failure_spike', type, 'warn',
        `${count} ${type} failures exceed the limit of ${thresholds.maxFailuresOfType}.`, ctx));
    }
  }
  if (thresholds.spentThisMonthUsd >= thresholds.monthlyBudgetUsd) {
    alerts.push(makeAlert('budget', 'monthly', 'critical',
      `Monthly spend has reached the budget of $${thresholds.monthlyBudgetUsd}.`, ctx));
  }
  return alerts;
}

export function regressionAlert(
  revertOf: NonNullable<Alert['revertOf']>,
  ctx: AlertContext,
): Alert {
  return {
    ...makeAlert('regression', JSON.stringify([revertOf.repo, revertOf.mergeSha]), 'critical',
      `Regression from ${revertOf.prUrl} (merge SHA ${revertOf.mergeSha}).`, ctx),
    revertOf,
  };
}
