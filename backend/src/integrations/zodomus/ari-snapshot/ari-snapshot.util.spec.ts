import {
  dayRowsChanged,
  dayRowsToOverlay,
  failureBackoffMs,
  nightsOf,
  overlayToDayRows,
  parseIdList,
  pickDueJobs,
  type AriDayRow,
  type AriSyncState,
} from './ari-snapshot.util';
import type { CalendarOverlayValue } from '../zodomus-sync.service';

const AT = new Date('2026-12-01T10:00:00Z');

function overlay(partial: Partial<CalendarOverlayValue> = {}): CalendarOverlayValue {
  return {
    blockedDays: [],
    restrictions: [],
    nightlyPrices: {},
    nightlyPricesFrom: {},
    nightlyPricesFromOpen: {},
    nightlyPriceMeta: {},
    otaCurrency: null,
    ariUnavailable: false,
    ...partial,
  };
}

describe('nightsOf', () => {
  it('lists nights of [from, to)', () => {
    expect(nightsOf('2026-12-30', '2027-01-02')).toEqual(['2026-12-30', '2026-12-31', '2027-01-01']);
  });
  it('is empty for an empty or reversed range', () => {
    expect(nightsOf('2026-12-01', '2026-12-01')).toEqual([]);
    expect(nightsOf('2026-12-05', '2026-12-01')).toEqual([]);
  });
});

describe('overlayToDayRows / dayRowsToOverlay', () => {
  const ov = overlay({
    blockedDays: ['2026-12-02'],
    restrictions: [
      { date: '2026-12-01', kind: 'minStay', minStay: 2 },
      { date: '2026-12-02', kind: 'closed' },
    ],
    nightlyPrices: { '2026-12-01': 500, '2026-12-03': 0 },
    nightlyPricesFrom: { '2026-12-01': 450 },
    nightlyPricesFromOpen: { '2026-12-01': 470 },
    nightlyPriceMeta: { '2026-12-01': { rateId: 'r1', rateName: 'Standard' } },
    otaCurrency: 'PLN',
  });

  it('stores every night of the window, also nights Booking said nothing about', () => {
    const rows = overlayToDayRows('p1', '2026-12-01', '2026-12-05', ov, AT);
    expect(rows.map((r) => r.date)).toEqual(['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04']);
    expect(rows[3]).toMatchObject({ blocked: false, price: null, restrictions: [], currency: 'PLN' });
  });

  it('keeps prices, a zero price, blocked nights, restrictions and the rate of each night', () => {
    const rows = overlayToDayRows('p1', '2026-12-01', '2026-12-05', ov, AT);
    expect(rows[0]).toMatchObject({
      blocked: false,
      price: 500,
      priceFrom: 450,
      priceFromOpen: 470,
      rateId: 'r1',
      rateName: 'Standard',
      restrictions: [{ date: '2026-12-01', kind: 'minStay', minStay: 2 }],
    });
    expect(rows[1]).toMatchObject({ blocked: true, restrictions: [{ date: '2026-12-02', kind: 'closed' }] });
    expect(rows[2]!.price).toBe(0);
  });

  it('round-trips to the same overlay the live read gave', () => {
    const rows = overlayToDayRows('p1', '2026-12-01', '2026-12-05', ov, AT);
    const back = dayRowsToOverlay([...rows].reverse());
    const { ariUnavailable: _ignored, ...rest } = ov;
    expect(back).toEqual(rest);
  });

  it('gives an empty overlay for no rows', () => {
    expect(dayRowsToOverlay([])).toEqual({
      blockedDays: [],
      restrictions: [],
      nightlyPrices: {},
      nightlyPricesFrom: {},
      nightlyPricesFromOpen: {},
      nightlyPriceMeta: {},
      otaCurrency: null,
    });
  });
});

describe('dayRowsChanged', () => {
  const base = overlayToDayRows(
    'p1',
    '2026-12-01',
    '2026-12-03',
    overlay({ nightlyPrices: { '2026-12-01': 500 }, restrictions: [{ date: '2026-12-02', kind: 'minStay', minStay: 2 }] }),
    AT,
  );
  const later = (rows: AriDayRow[]) => rows.map((r) => ({ ...r, fetchedAt: new Date('2026-12-01T11:00:00Z') }));

  it('is false when only the read time differs', () => {
    expect(dayRowsChanged(base, later(base))).toBe(false);
  });
  it('is true for a new price, a blocked night, other restrictions or a night never stored', () => {
    expect(dayRowsChanged(base, later(base).map((r, i) => (i === 0 ? { ...r, price: 510 } : r)))).toBe(true);
    expect(dayRowsChanged(base, later(base).map((r, i) => (i === 1 ? { ...r, blocked: true } : r)))).toBe(true);
    expect(
      dayRowsChanged(
        base,
        later(base).map((r, i) => (i === 1 ? { ...r, restrictions: [{ date: r.date, kind: 'minStay' as const, minStay: 3 }] } : r)),
      ),
    ).toBe(true);
    expect(dayRowsChanged(base.slice(0, 1), later(base))).toBe(true);
  });
  it('ignores the order of restrictions', () => {
    const two = [
      { date: '2026-12-01', kind: 'closed' as const },
      { date: '2026-12-01', kind: 'minStay' as const, minStay: 2 },
    ];
    const a = [{ ...base[0]!, restrictions: two }];
    const b = [{ ...base[0]!, restrictions: [...two].reverse() }];
    expect(dayRowsChanged(a, b)).toBe(false);
  });
  it('a price that went from a number to none is a change', () => {
    expect(dayRowsChanged(base, later(base).map((r, i) => (i === 0 ? { ...r, price: null } : r)))).toBe(true);
  });
});

describe('failureBackoffMs', () => {
  it('is 0, 5, 10, 20 … min, at most 2 h', () => {
    expect(failureBackoffMs(0)).toBe(0);
    expect(failureBackoffMs(1)).toBe(5 * 60_000);
    expect(failureBackoffMs(2)).toBe(10 * 60_000);
    expect(failureBackoffMs(3)).toBe(20 * 60_000);
    expect(failureBackoffMs(10)).toBe(2 * 60 * 60_000);
  });
});

describe('pickDueJobs', () => {
  const now = Date.parse('2026-12-01T12:00:00Z');
  const t = { nearRefreshMs: 60 * 60_000, farRefreshMs: 24 * 3_600_000, dirtyDelayMs: 30_000 };
  const fresh = new Date(now - 5 * 60_000);
  const state = (id: string, s: Partial<AriSyncState> = {}): [string, AriSyncState] => [
    id,
    {
      propertyId: id,
      nearFetchedAt: fresh,
      farFetchedAt: fresh,
      dirtyAt: null,
      lastAttemptAt: fresh,
      failCount: 0,
      ...s,
    },
  ];

  it('reads a never-read property: near first, then far', () => {
    expect(pickDueJobs(['a'], new Map(), now, t)).toEqual([
      { propertyId: 'a', scope: 'near' },
      { propertyId: 'a', scope: 'far' },
    ]);
  });

  it('nothing is due while everything is fresh', () => {
    expect(pickDueJobs(['a'], new Map([state('a')]), now, t)).toEqual([]);
  });

  it('a write to Booking waits the pause, then goes before everything else', () => {
    const states = new Map([
      state('stale', { nearFetchedAt: new Date(now - 2 * 3_600_000) }),
      state('justWritten', { dirtyAt: new Date(now - 10_000) }),
      state('written', { dirtyAt: new Date(now - 60_000) }),
    ]);
    expect(pickDueJobs(['stale', 'justWritten', 'written'], states, now, t)).toEqual([
      { propertyId: 'written', scope: 'near' },
      { propertyId: 'stale', scope: 'near' },
    ]);
  });

  it('stale near ranges go oldest first; far ranges come last', () => {
    const states = new Map([
      state('b', { nearFetchedAt: new Date(now - 2 * 3_600_000) }),
      state('c', { nearFetchedAt: new Date(now - 3 * 3_600_000), farFetchedAt: new Date(now - 25 * 3_600_000) }),
    ]);
    expect(pickDueJobs(['b', 'c'], states, now, t)).toEqual([
      { propertyId: 'c', scope: 'near' },
      { propertyId: 'b', scope: 'near' },
      { propertyId: 'c', scope: 'far' },
    ]);
  });

  it('a failing property waits its backoff, then is read again', () => {
    const failing = (ago: number) =>
      new Map([state('a', { nearFetchedAt: null, failCount: 2, lastAttemptAt: new Date(now - ago) })]);
    expect(pickDueJobs(['a'], failing(5 * 60_000), now, t)).toEqual([]);
    expect(pickDueJobs(['a'], failing(11 * 60_000), now, t)).toEqual([{ propertyId: 'a', scope: 'near' }]);
  });

  it('states of properties no longer in the list are ignored', () => {
    expect(pickDueJobs([], new Map([state('gone', { dirtyAt: new Date(0) })]), now, t)).toEqual([]);
  });
});

describe('parseIdList', () => {
  it('splits, trims and drops empties; anything else is empty', () => {
    expect([...parseIdList(' a, b ,,c ')]).toEqual(['a', 'b', 'c']);
    expect(parseIdList('').size).toBe(0);
    expect(parseIdList(undefined).size).toBe(0);
  });
});
