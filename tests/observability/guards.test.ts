import { describe, expect, it } from 'vitest';
import { admitAlert, regressionAlert } from '../../packages/observability/src/index.js';
import type { Alert, GuardConfig, GuardState, QueueItem } from '../../packages/observability/src/index.js';

const alert: Alert = {
  id: 'alert-1', kind: 'failure_spike', severity: 'warn', fingerprint: 'failure_spike:typecheck',
  sourceRunId: 'run-1', hop: 2, message: 'Typecheck failures increased.',
};
const now = Date.parse('2026-12-09T12:00:00Z');
const queued: QueueItem = {
  id: 'item-1', source: 'alert', repo: '', title: 'Typecheck', body: alert.message,
  hop: 1, fingerprint: alert.fingerprint, estCostUsd: 4, createdAt: new Date(now - 500).toISOString(),
};
const config: GuardConfig = { killSwitch: false, dedupeWindowMs: 1000, estCostUsd: 6 };
const state: GuardState = { now, spentThisMonthUsd: 91, queued: [queued] };

describe('alert admission', () => {
  it('checks kill switch, hop limit, duplicate, and budget in order', () => {
    const atHopLimit = { ...alert, hop: 3 };
    expect(admitAlert(atHopLimit, state, { ...config, killSwitch: true }))
      .toEqual({ admitted: false, reason: 'kill_switch' });
    expect(admitAlert(atHopLimit, state, config)).toEqual({ admitted: false, reason: 'hop_limit' });
    expect(admitAlert(alert, state, config)).toEqual({ admitted: false, reason: 'duplicate' });
    expect(admitAlert(alert, { ...state, now: now + 500 }, config))
      .toEqual({ admitted: false, reason: 'budget' });
  });

  it('admits again at dedupe expiry and allows the exact budget cap', () => {
    const atCap = { ...state, spentThisMonthUsd: 90 };
    expect(admitAlert(alert, { ...atCap, now: now + 499 }, config))
      .toEqual({ admitted: false, reason: 'duplicate' });

    const expired = { ...atCap, now: now + 500 };
    const result = admitAlert(alert, expired, config);
    expect(result).toMatchObject({
      admitted: true,
      item: {
        source: 'alert', hop: 3, parentId: alert.id, fingerprint: alert.fingerprint, estCostUsd: 6,
        createdAt: new Date(expired.now).toISOString(),
      },
    });
    expect(admitAlert(alert, expired, config)).toEqual(result);
  });

  it('creates a revert item with the PR, SHA, and required gates', () => {
    const revertOf = { repo: 'org/repo', prUrl: 'https://example.com/pulls/42', mergeSha: 'a1b2c3' };
    const regression = regressionAlert(revertOf, { sourceRunId: 'run-2', hop: 0 });
    const result = admitAlert(regression, { now, spentThisMonthUsd: 0, queued: [] }, config);

    expect(regression).toMatchObject({ kind: 'regression', revertOf });
    expect(result).toMatchObject({
      admitted: true,
      item: { source: 'revert', repo: revertOf.repo, hop: 1, fingerprint: regression.fingerprint },
    });
    if (!result.admitted) throw new Error(`Revert rejected: ${result.reason}`);
    expect(result.item.body).toContain(revertOf.prUrl);
    expect(result.item.body).toContain(revertOf.mergeSha);
    expect(result.item.body).toContain('same DAG validator, checks, and reviewer gate without bypass');
  });
});
