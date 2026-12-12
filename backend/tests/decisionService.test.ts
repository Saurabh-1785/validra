import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateTimeSavings,
  computeEvidenceBreakdown,
  computeRiceScore,
} from '../src/services/decisionService';

test('computeEvidenceBreakdown handles empty items safely', () => {
  const result = computeEvidenceBreakdown([]);
  assert.equal(result.overall_score, 0);
  assert.equal(result.feedback_volume, 0);
  assert.equal(result.semantic_agreement, 0);
  assert.equal(result.feedback_specificity, 0);
  assert.equal(result.supporting_feedback.length, 0);
  assert.match(result.disclaimer, /not a calibrated probability/i);
});

test('computeEvidenceBreakdown scores supporting feedback and attaches ref labels', () => {
  const items = Array.from({ length: 12 }, (_, idx) => ({
    id: `fb-${idx + 1}`,
    source: idx % 2 === 0 ? 'app_store' : 'intercom',
    author: `user_${idx + 1}`,
    content:
      'There are too many steps before I can complete my payment on the checkout screen after v2.4.0 update, causing cart abandonment.',
    timestamp: '2026-11-20T10:00:00Z',
    similarity_score: 0.88,
  }));

  const result = computeEvidenceBreakdown(items);
  assert.ok(result.overall_score > 75 && result.overall_score <= 100);
  assert.ok(result.feedback_volume > 70);
  assert.equal(result.semantic_agreement, 88);
  assert.ok(result.feedback_specificity >= 70);
  assert.equal(result.supporting_feedback.length, 12);
  assert.equal(result.supporting_feedback[0].ref_label, 'App store · Feedback #001');
  assert.equal(result.supporting_feedback[1].ref_label, 'Intercom · Feedback #002');
});

test('computeRiceScore ranks high-impact low-effort issues higher and respects overrides', () => {
  const items = [
    { id: '1', source: 'appstore', content: 'Payment failures during checkout flow on iOS' },
    { id: '2', source: 'intercom', content: 'Checkout payment keeps failing with timeout error' },
    { id: '3', source: 'reddit', content: 'Cannot complete payment due to gateway error' },
  ];

  const med = computeRiceScore({
    title: 'Payment failures',
    summary: 'Users cannot complete checkout payments',
    items,
    evidenceScore: 90,
    maxMentions: 5,
  });

  const lowEffort = computeRiceScore({
    title: 'Payment failures',
    summary: 'Users cannot complete checkout payments',
    items,
    evidenceScore: 90,
    maxMentions: 5,
    override: { effort_level: 'Low', impact: 95 },
  });

  assert.equal(lowEffort.effort_level, 'Low');
  assert.equal(lowEffort.is_overridden, true);
  assert.ok(lowEffort.rice_score > med.rice_score);
  assert.equal(lowEffort.priority_tier, 'high');
});

test('calculateTimeSavings computes saved minutes, reduction percentage, and speedup', () => {
  const result = calculateTimeSavings(180, 15);
  assert.equal(result.manual_minutes, 180);
  assert.equal(result.validra_minutes, 15);
  assert.equal(result.time_saved_minutes, 165);
  assert.equal(result.reduction_percent, 91.7);
  assert.equal(result.speedup_factor, 12);
});
