import type { ConfigService } from '@nestjs/config';
import type { Repository } from 'typeorm';
import { AriSnapshotService } from './ari-snapshot.service';
import type { OtaAriDayEntity } from './ota-ari-day.entity';
import type { OtaAriSyncStateEntity } from './ota-ari-sync-state.entity';
import type { CalendarOverlayValue, ZodomusSyncService } from '../zodomus-sync.service';
import type { ZodomusService } from '../zodomus.service';
import type { PropertyService } from '../../../property/property.service';
import type { CalendarGateway } from '../../../calendar/calendar.gateway';
import type { PropertyEntity } from '../../../property/entities/property.entity';
import { AIRBNB_CHANNEL_ID } from '../airbnb/airbnb-pilot.util';

const NOW = new Date('2026-12-01T10:00:00Z'); // Warsaw: 2026-12-01

/** Minimal stand-in for TypeORM find operators used by the service. */
type Op = { _type?: string; type?: string; _value?: unknown; value?: unknown };
function opType(v: unknown): string | null {
  if (v && typeof v === 'object' && ('_type' in (v as Op) || 'type' in (v as Op))) {
    return ((v as Op)._type ?? (v as Op).type) as string;
  }
  return null;
}
function opValue(v: unknown): unknown {
  return (v as Op)._value ?? (v as Op).value;
}
function matches(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([k, cond]) => {
    const val = row[k] as string;
    switch (opType(cond)) {
      case 'in':
        return (opValue(cond) as unknown[]).includes(val);
      case 'between': {
        const [a, b] = opValue(cond) as [string, string];
        return val >= a && val <= b;
      }
      case 'lessThan':
        return val < (opValue(cond) as string);
      case 'lessThanOrEqual': {
        const lim = opValue(cond) as unknown;
        if (val == null) return false;
        return lim instanceof Date ? new Date(val as unknown as Date).getTime() <= lim.getTime() : val <= (lim as string);
      }
      default:
        return val === cond;
    }
  });
}

function memRepo<T extends Record<string, unknown>>(key: (r: T) => string) {
  const rows = new Map<string, T>();
  const repo = {
    rows,
    find: jest.fn(async (o: { where: Record<string, unknown> }) =>
      [...rows.values()].filter((r) => matches(r, o.where)).map((r) => ({ ...r })),
    ),
    findOne: jest.fn(async (o: { where: Record<string, unknown> }) => {
      const r = [...rows.values()].find((x) => matches(x, o.where));
      return r ? { ...r } : null;
    }),
    create: jest.fn((v: T) => ({ ...v })),
    save: jest.fn(async (v: T) => {
      rows.set(key(v), { ...v });
      return v;
    }),
    upsert: jest.fn(async (list: T[] | T) => {
      for (const v of Array.isArray(list) ? list : [list]) rows.set(key(v), { ...(rows.get(key(v)) ?? {}), ...v } as T);
    }),
    update: jest.fn(async (where: Record<string, unknown>, set: Partial<T>) => {
      for (const [k, r] of [...rows]) if (matches(r, where)) rows.set(k, { ...r, ...set });
    }),
    delete: jest.fn(async (where: Record<string, unknown>) => {
      for (const [k, r] of [...rows]) if (matches(r, where)) rows.delete(k);
    }),
  };
  return repo;
}

function prop(id: string, linked = true): PropertyEntity {
  return { id, timezone: 'Europe/Warsaw', linked } as unknown as PropertyEntity;
}

function ov(partial: Partial<CalendarOverlayValue> = {}): CalendarOverlayValue {
  return {
    blockedDays: [],
    restrictions: [],
    nightlyPrices: {},
    nightlyPricesFrom: {},
    nightlyPricesFromOpen: {},
    nightlyPriceMeta: {},
    otaCurrency: 'PLN',
    ariUnavailable: false,
    ...partial,
  };
}

function setup(env: Record<string, unknown> = {}) {
  const config = {
    get: (k: string) =>
      ({ ZODOMUS_ARI_SNAPSHOT_ENABLED: true, ZODOMUS_ARI_SNAPSHOT_GAP_MS: 3000, ...env } as Record<string, unknown>)[k],
  } as unknown as ConfigService;
  const zodomus = { isEnabled: true } as unknown as ZodomusService;
  const fetchOverlayWindowPaced = jest.fn(
    async (_p: PropertyEntity, from: string, _to: string, _gapMs: number): Promise<CalendarOverlayValue | null> =>
      ov({ nightlyPrices: { [from]: 500 } }),
  );
  const sync = {
    isPropertyZodomusLinked: (p: PropertyEntity) => Boolean((p as unknown as { linked: boolean }).linked),
    fetchOverlayWindowPaced,
  } as unknown as ZodomusSyncService;
  const properties = [prop('p1'), prop('p2'), prop('unlinked', false)];
  const propertyService = {
    findAllWithZodomus: jest.fn(async () => properties),
    getExternalListingIdForZodomusChannel: jest.fn((p: PropertyEntity) => (p.id === 'p3' ? 'ext-p1' : `ext-${p.id}`)),
  } as unknown as PropertyService;
  const emitCalendarChanged = jest.fn();
  const gateway = { emitCalendarChanged } as unknown as CalendarGateway;
  const days = memRepo<Record<string, unknown>>((r) => `${r.propertyId}:${r.date}`);
  const states = memRepo<Record<string, unknown>>((r) => String(r.propertyId));
  const svc = new AriSnapshotService(
    zodomus,
    sync,
    propertyService,
    gateway,
    config,
    days as unknown as Repository<OtaAriDayEntity>,
    states as unknown as Repository<OtaAriSyncStateEntity>,
  );
  return { svc, fetchOverlayWindowPaced, emitCalendarChanged, days, states, properties, propertyService };
}

beforeEach(() => {
  jest.useFakeTimers({
    now: NOW,
    doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'queueMicrotask'],
  });
});
afterEach(() => jest.useRealTimers());

describe('AriSnapshotService — switches', () => {
  it('off by default: not used for any property, a run reads nothing, writes are ignored', async () => {
    const t = setup({ ZODOMUS_ARI_SNAPSHOT_ENABLED: false });
    expect(t.svc.enabled).toBe(false);
    expect(t.svc.enabledFor(prop('p1'))).toBe(false);
    await t.svc.tick();
    await t.svc.onAriWritten({ channelId: 1, externalPropertyId: 'ext-p1' });
    expect(t.fetchOverlayWindowPaced).not.toHaveBeenCalled();
    expect(t.states.rows.size).toBe(0);
  });

  it('off when Zodomus itself is off', () => {
    const t = setup();
    (t.svc as unknown as { zodomus: { isEnabled: boolean } }).zodomus.isEnabled = false;
    expect(t.svc.enabledFor(prop('p1'))).toBe(false);
  });

  it('only linked properties; with an allowlist only those', () => {
    const t = setup();
    expect(t.svc.enabledFor(prop('p1'))).toBe(true);
    expect(t.svc.enabledFor(prop('unlinked', false))).toBe(false);
    const a = setup({ ZODOMUS_ARI_SNAPSHOT_PROPERTY_IDS: 'p2' });
    expect(a.svc.enabledFor(prop('p1'))).toBe(false);
    expect(a.svc.enabledFor(prop('p2'))).toBe(true);
  });
});

describe('AriSnapshotService.covers', () => {
  it('windows ending within today + FAR_DAYS (exclusive end + 1) are covered, later ones are not', () => {
    const t = setup();
    expect(t.svc.covers(prop('p1'), '2027-12-02')).toBe(true);
    expect(t.svc.covers(prop('p1'), '2027-12-03')).toBe(false);
  });
});

describe('AriSnapshotService.rangeOf', () => {
  it('near = yesterday … today+90, far = today+90 … today+365 (property time zone)', () => {
    const t = setup();
    expect(t.svc.rangeOf(prop('p1'), 'near')).toEqual({ from: '2026-11-30', to: '2027-03-01' });
    expect(t.svc.rangeOf(prop('p1'), 'far')).toEqual({ from: '2027-03-01', to: '2027-12-01' });
  });
  it('uses the configured days', () => {
    const t = setup({ ZODOMUS_ARI_SNAPSHOT_NEAR_DAYS: 30, ZODOMUS_ARI_SNAPSHOT_FAR_DAYS: 60 });
    expect(t.svc.rangeOf(prop('p1'), 'near').to).toBe('2026-12-31');
    expect(t.svc.rangeOf(prop('p1'), 'far')).toEqual({ from: '2026-12-31', to: '2027-01-30' });
  });
});

describe('AriSnapshotService.refresh', () => {
  it('reads the near range in ≤28-night windows with the configured pause and stores every night', async () => {
    const t = setup();
    const r = await t.svc.refresh(prop('p1'), { propertyId: 'p1', scope: 'near' });
    expect(r).toEqual({ ok: true, changed: true });
    // 2026-11-30 … 2027-03-01 = 91 nights → 4 windows
    expect(t.fetchOverlayWindowPaced.mock.calls.map((c) => [c[1], c[2], c[3]])).toEqual([
      ['2026-11-30', '2026-12-28', 3000],
      ['2026-12-28', '2027-01-25', 3000],
      ['2027-01-25', '2027-02-22', 3000],
      ['2027-02-22', '2027-03-01', 3000],
    ]);
    expect(t.days.rows.size).toBe(91);
    expect(t.days.rows.get('p1:2026-11-30')).toMatchObject({ price: 500, currency: 'PLN' });
    expect(t.states.rows.get('p1')).toMatchObject({ failCount: 0, lastError: null, nearFetchedAt: NOW });
    expect(t.emitCalendarChanged).toHaveBeenCalledTimes(1);
    expect(t.emitCalendarChanged).toHaveBeenCalledWith({ propertyId: 'p1', source: 'ota-ari-snapshot' });
  });

  it('a second read with the same data changes nothing and does not ping the calendar', async () => {
    const t = setup();
    await t.svc.refresh(prop('p1'), { propertyId: 'p1', scope: 'near' });
    t.emitCalendarChanged.mockClear();
    const r = await t.svc.refresh(prop('p1'), { propertyId: 'p1', scope: 'near' });
    expect(r).toEqual({ ok: true, changed: false });
    expect(t.emitCalendarChanged).not.toHaveBeenCalled();
  });

  it('a failure keeps what was read, stops the property, counts the failure, keeps the old read time', async () => {
    const t = setup();
    const earlier = new Date('2026-12-01T08:00:00Z');
    t.states.rows.set('p1', { propertyId: 'p1', nearFetchedAt: earlier, farFetchedAt: null, dirtyAt: null, failCount: 0 });
    t.fetchOverlayWindowPaced
      .mockResolvedValueOnce(ov({ nightlyPrices: { '2026-11-30': 480 } }))
      .mockRejectedValueOnce(new Error('HTTP 500'));
    const r = await t.svc.refresh(prop('p1'), { propertyId: 'p1', scope: 'near' });
    expect(r.ok).toBe(false);
    expect(t.fetchOverlayWindowPaced).toHaveBeenCalledTimes(2);
    expect(t.days.rows.size).toBe(28);
    expect(t.states.rows.get('p1')).toMatchObject({ failCount: 1, nearFetchedAt: earlier });
    expect(String(t.states.rows.get('p1')!.lastError)).toContain('HTTP 500');
    expect(t.emitCalendarChanged).toHaveBeenCalledTimes(1); // the first window did change
  });

  it('«Booking did not answer» (ariUnavailable) is a failure and overwrites nothing', async () => {
    const t = setup();
    t.days.rows.set('p1:2026-11-30', { propertyId: 'p1', date: '2026-11-30', price: 450 });
    t.fetchOverlayWindowPaced.mockResolvedValueOnce(ov({ ariUnavailable: true }));
    const r = await t.svc.refresh(prop('p1'), { propertyId: 'p1', scope: 'near' });
    expect(r).toEqual({ ok: false, changed: false });
    expect(t.days.rows.get('p1:2026-11-30')).toMatchObject({ price: 450 });
    expect(t.states.rows.get('p1')).toMatchObject({ failCount: 1 });
  });

  it('a re-read after a write tells the page even when nothing changed (it waits on it)', async () => {
    const t = setup();
    await t.svc.refresh(prop('p1'), { propertyId: 'p1', scope: 'near' });
    t.emitCalendarChanged.mockClear();
    t.states.rows.set('p1', { ...t.states.rows.get('p1')!, dirtyAt: new Date(NOW.getTime() - 20_000) });
    const r = await t.svc.refresh(prop('p1'), { propertyId: 'p1', scope: 'near' });
    expect(r.changed).toBe(false);
    expect(t.emitCalendarChanged).toHaveBeenCalledTimes(1);
  });

  it('a database error while storing is recorded as a failure (backoff), not retried every run', async () => {
    const t = setup();
    t.days.upsert.mockRejectedValueOnce(new Error('db write failed'));
    const r = await t.svc.refresh(prop('p1'), { propertyId: 'p1', scope: 'near' });
    expect(r.ok).toBe(false);
    expect(t.fetchOverlayWindowPaced).toHaveBeenCalledTimes(1);
    expect(t.states.rows.get('p1')).toMatchObject({ failCount: 1 });
  });

  it('prices are stored rounded to cents', async () => {
    const t = setup();
    t.fetchOverlayWindowPaced.mockResolvedValueOnce(ov({ nightlyPrices: { '2026-11-30': 499.999 } }));
    await t.svc.refresh(prop('p1'), { propertyId: 'p1', scope: 'near' });
    expect(t.days.rows.get('p1:2026-11-30')!.price).toBe(500);
  });

  it('a property without a readable channel is a failure (null overlay)', async () => {
    const t = setup();
    t.fetchOverlayWindowPaced.mockResolvedValueOnce(null as never);
    expect((await t.svc.refresh(prop('p1'), { propertyId: 'p1', scope: 'near' })).ok).toBe(false);
  });

  it('success after failures resets the count', async () => {
    const t = setup();
    t.states.rows.set('p1', { propertyId: 'p1', failCount: 3, lastError: 'x', dirtyAt: null });
    await t.svc.refresh(prop('p1'), { propertyId: 'p1', scope: 'near' });
    expect(t.states.rows.get('p1')).toMatchObject({ failCount: 0, lastError: null });
  });

  it('far read sets farFetchedAt and leaves the near state alone', async () => {
    const t = setup();
    await t.svc.refresh(prop('p1'), { propertyId: 'p1', scope: 'far' });
    expect(t.fetchOverlayWindowPaced.mock.calls[0]![1]).toBe('2027-03-01');
    expect(t.states.rows.get('p1')).toMatchObject({ farFetchedAt: NOW });
    expect(t.states.rows.get('p1')!.nearFetchedAt ?? null).toBeNull();
  });

  it('clears «write pending» only when the write came before the read started', async () => {
    const t = setup();
    t.states.rows.set('p1', { propertyId: 'p1', failCount: 0, dirtyAt: new Date(NOW.getTime() - 60_000) });
    await t.svc.refresh(prop('p1'), { propertyId: 'p1', scope: 'near' });
    expect(t.states.rows.get('p1')!.dirtyAt).toBeNull();

    const late = setup();
    const after = new Date(NOW.getTime() + 5_000);
    late.fetchOverlayWindowPaced.mockImplementationOnce(async () => {
      late.states.rows.set('p1', { propertyId: 'p1', failCount: 0, dirtyAt: after });
      return ov();
    });
    await late.svc.refresh(prop('p1'), { propertyId: 'p1', scope: 'near' });
    expect(late.states.rows.get('p1')!.dirtyAt).toEqual(after);
  });
});

describe('AriSnapshotService — writes to Booking', () => {
  it('a Booking write marks the property for re-read', async () => {
    const t = setup();
    await t.svc.onAriWritten({ channelId: 1, externalPropertyId: 'ext-p1', lastNight: '2026-12-10' });
    expect(t.states.rows.get('p1')).toMatchObject({ dirtyAt: NOW });
  });

  it('while the module runs, a write schedules a run right after the pause (each write moves it)', async () => {
    const t = setup();
    const spy = jest.spyOn(global, 'setTimeout');
    const clear = jest.spyOn(global, 'clearTimeout');
    (t.svc as unknown as { timer: unknown }).timer = setInterval(() => undefined, 1_000_000);
    await t.svc.onAriWritten({ channelId: 1, externalPropertyId: 'ext-p1' });
    await t.svc.onAriWritten({ channelId: 1, externalPropertyId: 'ext-p1' });
    const soon = spy.mock.calls.filter((c) => c[1] === AriSnapshotService.DIRTY_DELAY_MS + 500);
    expect(soon).toHaveLength(2);
    expect(clear).toHaveBeenCalled();
    t.svc.onModuleDestroy();
    spy.mockRestore();
    clear.mockRestore();
  });

  it('module not running (flag just turned on, tests) → no timer from a write', async () => {
    const t = setup();
    const spy = jest.spyOn(global, 'setTimeout');
    await t.svc.onAriWritten({ channelId: 1, externalPropertyId: 'ext-p1' });
    expect(spy.mock.calls.filter((c) => c[1] === AriSnapshotService.DIRTY_DELAY_MS + 500)).toHaveLength(0);
    spy.mockRestore();
  });

  it('a write past the near range also makes the far range due', async () => {
    const t = setup();
    t.states.rows.set('p1', { propertyId: 'p1', failCount: 0, farFetchedAt: NOW });
    await t.svc.onAriWritten({ channelId: 1, externalPropertyId: 'ext-p1', lastNight: '2027-05-01' });
    expect(t.states.rows.get('p1')).toMatchObject({ dirtyAt: NOW, farFetchedAt: null });
  });

  it('ignores Airbnb writes, unknown properties and properties outside the allowlist', async () => {
    const t = setup({ ZODOMUS_ARI_SNAPSHOT_PROPERTY_IDS: 'p2' });
    await t.svc.onAriWritten({ channelId: AIRBNB_CHANNEL_ID, externalPropertyId: 'ext-p2' });
    await t.svc.onAriWritten({ channelId: 1, externalPropertyId: 'ext-nobody' });
    await t.svc.onAriWritten({ channelId: 1, externalPropertyId: 'ext-p1' });
    await t.svc.onAriWritten({ channelId: 1, externalPropertyId: '' });
    expect(t.states.rows.size).toBe(0);
  });

  it('every property behind the same Booking id is marked (rooms of one Booking property)', async () => {
    const t = setup();
    t.properties.push(prop('p3'));
    await t.svc.onAriWritten({ channelId: 1, externalPropertyId: 'ext-p1' });
    expect([...t.states.rows.keys()].sort()).toEqual(['p1', 'p3']);
  });

  it('a lookup error is swallowed (the write itself already succeeded)', async () => {
    const t = setup();
    (t.propertyService.findAllWithZodomus as jest.Mock).mockRejectedValueOnce(new Error('db down'));
    await expect(t.svc.onAriWritten({ channelId: 1, externalPropertyId: 'ext-p1' })).resolves.toBeUndefined();
  });
});

describe('AriSnapshotService.tick', () => {
  it('reads near then far for every linked property, then stops: nothing due', async () => {
    const t = setup({ ZODOMUS_ARI_SNAPSHOT_NEAR_DAYS: 20, ZODOMUS_ARI_SNAPSHOT_FAR_DAYS: 40 });
    await t.svc.tick();
    const order = t.fetchOverlayWindowPaced.mock.calls.map((c) => `${(c[0] as PropertyEntity).id}:${c[1]}`);
    expect(order).toEqual(['p1:2026-11-30', 'p2:2026-11-30', 'p1:2026-12-21', 'p2:2026-12-21']);
    t.fetchOverlayWindowPaced.mockClear();
    await t.svc.tick();
    expect(t.fetchOverlayWindowPaced).not.toHaveBeenCalled();
  });

  it('a failing property does not block the others and is not retried in the same run', async () => {
    const t = setup({ ZODOMUS_ARI_SNAPSHOT_NEAR_DAYS: 20, ZODOMUS_ARI_SNAPSHOT_FAR_DAYS: 20 });
    t.fetchOverlayWindowPaced.mockImplementation(async (p: PropertyEntity, from: string) => {
      if (p.id === 'p1') throw new Error('refused');
      return ov({ nightlyPrices: { [from]: 1 } });
    });
    await t.svc.tick();
    const ids = t.fetchOverlayWindowPaced.mock.calls.map((c) => (c[0] as PropertyEntity).id);
    expect(ids.filter((x) => x === 'p1')).toHaveLength(1);
    expect(ids).toContain('p2');
    expect(t.states.rows.get('p1')).toMatchObject({ failCount: 1 });
  });

  it('a listing Zodomus put on hold is skipped; released or expired hold is read', async () => {
    const t = setup({ ZODOMUS_ARI_SNAPSHOT_NEAR_DAYS: 20, ZODOMUS_ARI_SNAPSHOT_FAR_DAYS: 20 });
    const hold = (until: Date | null) => [{ otaPlatform: { zodomusChannelId: 1 }, zodomusSyncBlockedUntil: until }];
    (t.properties[0] as unknown as { channelListings: unknown }).channelListings = hold(new Date(NOW.getTime() + 3_600_000));
    (t.properties[1] as unknown as { channelListings: unknown }).channelListings = hold(new Date(NOW.getTime() - 1));
    await t.svc.tick();
    expect(t.fetchOverlayWindowPaced.mock.calls.map((c) => (c[0] as PropertyEntity).id)).toEqual(['p2']);
  });

  it('if even the state cannot be saved, the property waits 5 min in memory instead of being re-read every run', async () => {
    const t = setup({ ZODOMUS_ARI_SNAPSHOT_NEAR_DAYS: 20, ZODOMUS_ARI_SNAPSHOT_FAR_DAYS: 20 });
    t.states.upsert.mockImplementation(async () => {
      throw new Error('db down');
    });
    await t.svc.tick();
    const first = t.fetchOverlayWindowPaced.mock.calls.length;
    expect(first).toBe(2); // p1 and p2 once each
    await t.svc.tick();
    expect(t.fetchOverlayWindowPaced.mock.calls.length).toBe(first);
  });

  it('never runs twice at once', async () => {
    const t = setup({ ZODOMUS_ARI_SNAPSHOT_NEAR_DAYS: 20, ZODOMUS_ARI_SNAPSHOT_FAR_DAYS: 20 });
    await Promise.all([t.svc.tick(), t.svc.tick()]);
    expect(t.fetchOverlayWindowPaced).toHaveBeenCalledTimes(2); // p1 near + p2 near, once each
  });

  it('drops nights older than 60 days', async () => {
    const t = setup({ ZODOMUS_ARI_SNAPSHOT_NEAR_DAYS: 20, ZODOMUS_ARI_SNAPSHOT_FAR_DAYS: 20 });
    t.days.rows.set('p1:2026-09-01', { propertyId: 'p1', date: '2026-09-01' });
    t.days.rows.set('p1:2026-10-15', { propertyId: 'p1', date: '2026-10-15' });
    await t.svc.tick();
    expect(t.days.rows.has('p1:2026-09-01')).toBe(false);
    expect(t.days.rows.has('p1:2026-10-15')).toBe(true);
  });
});

describe('AriSnapshotService.readOverlays', () => {
  it('returns the stored nights as the calendar overlay with the oldest read time', async () => {
    const t = setup({ ZODOMUS_ARI_SNAPSHOT_FAR_DAYS: 20, ZODOMUS_ARI_SNAPSHOT_NEAR_DAYS: 20 });
    t.states.rows.set('p1', { propertyId: 'p1', failCount: 0, nearFetchedAt: new Date('2026-12-01T09:00:00Z') });
    t.days.rows.set('p1:2026-12-01', {
      propertyId: 'p1',
      date: '2026-12-01',
      blocked: true,
      price: 500,
      priceFrom: null,
      priceFromOpen: null,
      rateId: null,
      rateName: null,
      restrictions: [],
      currency: 'PLN',
      fetchedAt: new Date('2026-12-01T09:00:00Z'),
    });
    t.days.rows.set('p1:2026-12-02', {
      propertyId: 'p1',
      date: '2026-12-02',
      blocked: false,
      price: 520,
      priceFrom: null,
      priceFromOpen: null,
      rateId: null,
      rateName: null,
      restrictions: [],
      currency: 'PLN',
      fetchedAt: new Date('2026-12-01T09:30:00Z'),
    });
    const got = await t.svc.readOverlays([prop('p1')], '2026-12-01', '2026-12-03');
    expect(got.get('p1')).toEqual({
      overlay: expect.objectContaining({
        blockedDays: ['2026-12-01'],
        nightlyPrices: { '2026-12-01': 500, '2026-12-02': 520 },
        otaCurrency: 'PLN',
        ariUnavailable: false,
      }),
      fetchedAt: '2026-12-01T09:00:00.000Z',
      pending: false,
      refreshing: false,
      stale: false,
    });
  });

  it('nights not read yet → pending; past nights and nights beyond the kept range never count', async () => {
    const t = setup({ ZODOMUS_ARI_SNAPSHOT_FAR_DAYS: 20, ZODOMUS_ARI_SNAPSHOT_NEAR_DAYS: 20 });
    expect((await t.svc.readOverlays([prop('p1')], '2026-12-01', '2026-12-03')).get('p1')).toMatchObject({
      pending: true,
      fetchedAt: null,
    });
    expect((await t.svc.readOverlays([prop('p1')], '2026-11-01', '2026-11-29')).get('p1')!.pending).toBe(false);
    expect((await t.svc.readOverlays([prop('p1')], '2027-02-01', '2027-02-10')).get('p1')!.pending).toBe(false);
  });

  it('«refreshing» while a write to Booking waits for its re-read — not when reads fail, not past 5 min', async () => {
    const t = setup();
    const refreshing = async (st: Record<string, unknown>) => {
      t.states.rows.set('p1', { propertyId: 'p1', failCount: 0, ...st });
      return (await t.svc.readOverlays([prop('p1')], '2026-12-01', '2026-12-02')).get('p1')!.refreshing;
    };
    expect(await refreshing({ dirtyAt: NOW })).toBe(true);
    expect(await refreshing({ dirtyAt: null })).toBe(false);
    expect(await refreshing({ dirtyAt: NOW, failCount: 1, lastAttemptAt: NOW })).toBe(false); // its re-read failed
    expect(await refreshing({ dirtyAt: NOW, failCount: 1, lastAttemptAt: new Date(NOW.getTime() - 1) })).toBe(true);
    expect(await refreshing({ dirtyAt: new Date(NOW.getTime() - 6 * 60_000) })).toBe(false);
  });

  it('nights before yesterday are not shown and do not age the read time (as the live read)', async () => {
    const t = setup();
    t.states.rows.set('p1', { propertyId: 'p1', failCount: 0, nearFetchedAt: NOW });
    const row = (date: string, at: string, price: number) => ({
      propertyId: 'p1',
      date,
      blocked: false,
      price,
      restrictions: [],
      currency: 'PLN',
      fetchedAt: new Date(at),
    });
    t.days.rows.set('p1:2026-11-20', row('2026-11-20', '2026-11-19T09:00:00Z', 300));
    t.days.rows.set('p1:2026-11-30', row('2026-11-30', '2026-12-01T09:00:00Z', 310));
    t.days.rows.set('p1:2026-12-01', row('2026-12-01', '2026-12-01T09:30:00Z', 320));
    const got = (await t.svc.readOverlays([prop('p1')], '2026-11-01', '2026-12-02')).get('p1')!;
    expect(got.overlay.nightlyPrices).toEqual({ '2026-11-30': 310, '2026-12-01': 320 });
    expect(got.fetchedAt).toBe('2026-12-01T09:00:00.000Z');
    expect(got.stale).toBe(false);
  });

  it('«stale» by the refresh of the part shown: near late > 2 h, far late > 48 h', async () => {
    const t = setup({ ZODOMUS_ARI_SNAPSHOT_NEAR_DAYS: 20, ZODOMUS_ARI_SNAPSHOT_FAR_DAYS: 40 });
    const at = (h: number) => new Date(NOW.getTime() - h * 3_600_000);
    const put = (date: string) =>
      t.days.rows.set(`p1:${date}`, { propertyId: 'p1', date, blocked: false, price: 1, restrictions: [], fetchedAt: NOW });
    put('2026-12-05'); // near
    put('2026-12-30'); // far (near ends 2026-12-21)
    const stale = async (st: Record<string, unknown>, from: string, to: string) => {
      t.states.rows.set('p1', { propertyId: 'p1', failCount: 0, ...st });
      return (await t.svc.readOverlays([prop('p1')], from, to)).get('p1')!.stale;
    };
    expect(await stale({ nearFetchedAt: at(1.5), farFetchedAt: at(30) }, '2026-12-01', '2026-12-10')).toBe(false);
    expect(await stale({ nearFetchedAt: at(3), farFetchedAt: at(30) }, '2026-12-01', '2026-12-10')).toBe(true);
    expect(await stale({ nearFetchedAt: at(3), farFetchedAt: at(30) }, '2026-12-25', '2027-01-05')).toBe(false);
    expect(await stale({ nearFetchedAt: at(1), farFetchedAt: at(50) }, '2026-12-25', '2027-01-05')).toBe(true);
    expect(await stale({ nearFetchedAt: at(1.2), failCount: 1 }, '2026-12-01', '2026-12-10')).toBe(true);
    // a failure elsewhere does not flag a part that is still fresh
    expect(await stale({ nearFetchedAt: at(0.5), farFetchedAt: at(30), failCount: 1 }, '2026-12-01', '2026-12-10')).toBe(false);
  });

  it('nothing stored and the last reads failed → «Booking не ответил», not «loading»', async () => {
    const t = setup();
    t.states.rows.set('p1', { propertyId: 'p1', failCount: 2 });
    const got = (await t.svc.readOverlays([prop('p1')], '2026-12-01', '2026-12-03')).get('p1')!;
    expect(got.overlay.ariUnavailable).toBe(true);
    expect(got.pending).toBe(false);
  });

  it('stored nights from before a failure are still shown (with their read time)', async () => {
    const t = setup();
    t.states.rows.set('p1', { propertyId: 'p1', failCount: 2 });
    t.days.rows.set('p1:2026-12-01', {
      propertyId: 'p1',
      date: '2026-12-01',
      blocked: false,
      price: 400,
      restrictions: [],
      currency: 'PLN',
      fetchedAt: new Date('2026-11-30T09:00:00Z'),
    });
    const got = (await t.svc.readOverlays([prop('p1')], '2026-12-01', '2026-12-02')).get('p1')!;
    expect(got.overlay.ariUnavailable).toBe(false);
    expect(got.overlay.nightlyPrices).toEqual({ '2026-12-01': 400 });
    expect(got.fetchedAt).toBe('2026-11-30T09:00:00.000Z');
    expect(got.stale).toBe(true);
  });

  it('several properties in one read; an empty list or range asks nothing', async () => {
    const t = setup();
    const got = await t.svc.readOverlays([prop('p1'), prop('p2')], '2026-12-01', '2026-12-02');
    expect([...got.keys()]).toEqual(['p1', 'p2']);
    expect(t.days.find).toHaveBeenCalledTimes(1);
    t.days.find.mockClear();
    expect((await t.svc.readOverlays([], '2026-12-01', '2026-12-02')).size).toBe(0);
    expect((await t.svc.readOverlays([prop('p1')], '2026-12-02', '2026-12-02')).size).toBe(0);
    expect(t.days.find).not.toHaveBeenCalled();
  });
});
