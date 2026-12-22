import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { addDaysYmd, examplePrice, leadTimeline, loweringFilled, loweringKey, signed, sortLadder } from './lowering-ui';
import type { LoweringSettings } from '../api';

const S: LoweringSettings = {
  lead: {
    mode: 'ladder',
    ladder: [
      { kind: 'hour', hour: 13, pct: 5 },
      { kind: 'days', days: 3, pct: 10 },
      { kind: 'hour', hour: 8, pct: 5 },
      { kind: 'days', days: 1, pct: 5 },
      { kind: 'hour', hour: 18, pct: 5 },
    ],
    smooth: { startDays: 14, maxPct: 25 },
  },
  occupancy: {
    mode: 'month',
    pacing: { windows: [{ fromDay: 0, toDay: 7, targetPct: 70 }], stepPoints: 10, stepPct: 3, maxDownPct: 15, maxUpPct: 10 },
    month: { daysBefore: 14, tiers: [{ unsoldPct: 80, pct: 10 }] },
  },
  gap: { enabled: true, maxNights: 2, pct: 15 },
  limits: { maxDiscountPct: 30, maxRaisePct: 15, checkInHour: 15, countAirbnbDeals: true, horizonDays: 60 },
};

describe('lowering-ui', () => {
  it('sortLadder: days far first, then hours', () => {
    assert.deepEqual(
      sortLadder(S.lead.ladder).map((s) => (s.kind === 'days' ? `d${s.days}` : `h${s.hour}`)),
      ['d3', 'd1', 'h8', 'h13', 'h18'],
    );
  });

  it('ladder timeline adds up and stops at the largest discount', () => {
    const t = leadTimeline({ ...S, limits: { ...S.limits, maxDiscountPct: 25 } });
    assert.deepEqual(t.map((m) => m.totalPct), [10, 15, 20, 25, 25]);
    assert.deepEqual(t.map((m) => m.capped), [false, false, false, false, true]);
  });

  it('smooth timeline: from the start day to the full discount at the check-in hour', () => {
    const t = leadTimeline({ ...S, lead: { ...S.lead, mode: 'smooth' } });
    assert.deepEqual(t.map((m) => (m.kind === 'smooth' ? m.days : -1)), [14, 7, 3, 1, 0]);
    // 12.5 → 10, 19.6 → 15, 23.2 → 20 (steps of 5)
    assert.deepEqual(t.map((m) => m.totalPct), [0, 10, 15, 20, 25]);
  });

  it('lead off: no moments', () => assert.deepEqual(leadTimeline({ ...S, lead: { ...S.lead, mode: 'off' } }), []));

  it('loweringFilled: an empty field (NaN) or a fraction is not filled', () => {
    assert.equal(loweringFilled(S), true);
    assert.equal(loweringFilled({ ...S, gap: { ...S.gap, pct: Number.NaN } }), false);
    assert.equal(loweringFilled({ ...S, limits: { ...S.limits, maxDiscountPct: 2.5 } }), false);
  });

  it('loweringKey ignores the order the ladder was typed in', () => {
    const r = { ...S, lead: { ...S.lead, ladder: [...S.lead.ladder].reverse() } };
    assert.equal(loweringKey(true, S), loweringKey(true, r));
    assert.notEqual(loweringKey(true, S), loweringKey(false, S));
  });

  it('helpers', () => {
    assert.equal(examplePrice(100, 30), 70);
    assert.equal(examplePrice(333, 15), 283);
    assert.equal(signed(-5), '−5 %');
    assert.equal(signed(5), '+5 %');
    assert.equal(signed(0), '0 %');
    assert.equal(addDaysYmd('2026-12-31', 1), '2027-01-01');
  });
});
