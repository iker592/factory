import { expect, it } from 'vitest';
import { detectAlerts } from '../../packages/observability/src/index.js';
import type { FactoryMetrics } from '../../packages/observability/src/index.js';

it('detects threshold breaches with fingerprints stable across source runs', () => {
  const current: FactoryMetrics = {
    totalRuns: 4, finishedRuns: 4, passRate: 0.5, meanRetries: 0,
    failureTypes: { typecheck: 3, lint: 2 }, costUsd: 1, cacheHitRate: 0,
  };
  const thresholds = {
    minPassRate: 0.75, maxFailuresOfType: 2, monthlyBudgetUsd: 100, spentThisMonthUsd: 100,
  };
  const alerts = detectAlerts(current, thresholds, { sourceRunId: 'first', hop: 0 });
  const next = detectAlerts(current, thresholds, { sourceRunId: 'second', hop: 1 });

  expect(alerts.map((alert) => alert.fingerprint))
    .toEqual(['pass_rate_drop:factory', 'failure_spike:typecheck', 'budget:monthly']);
  expect(next.map((alert) => alert.fingerprint)).toEqual(alerts.map((alert) => alert.fingerprint));
  expect(detectAlerts(current, {
    ...thresholds, minPassRate: 0.5, maxFailuresOfType: 3, spentThisMonthUsd: 99,
  }, { sourceRunId: 'first', hop: 0 })).toEqual([]);
});
