import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { DataSource, Repository } from 'typeorm';
import { PricingConfig } from './pricing-config';
import { PricingLoweringService } from './pricing-lowering.service';
import { loweringSaveSchema } from './dto/pricing-lowering.dto';
import { autoChannelPrice } from './autoprice.util';
import { DEFAULT_LOWERING_SETTINGS, addDays, type LoweringSettings } from './lowering.util';
import type { PricingService } from './pricing.service';
import type { PricingBasePriceService } from './pricing-base-price.service';
import type { CalendarDatesService } from '../calendar-dates/calendar-dates.service';
import type { PropertyService } from '../property/property.service';
import type { BookingEntity } from '../booking/entities/booking.entity';
import type { PropertyAirbnbDealsEntity } from './entities/property-airbnb-deals.entity';
import type {
  PricingLoweringRunEntity,
  PricingLoweringSettingsEntity,
  PropertyLoweringPriceEntity,
} from './entities/pricing-lowering.entity';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import { AIRBNB_OWN_PRICES_CHANGED } from '../airbnb/airbnb-own-price.service';

const OWNER: JwtPayload = { sub: 'u1', email: 'anna@example.com', role: 'OWNER' };
const OWNER_ID = 'o1';
const PILOT = { id: 'p-andersa', name: 'Andersa', timezone: 'Europe/Warsaw' };
const OTHER = { id: 'p-other', name: 'Другой', timezone: 'Europe/Warsaw' };
const OFF_BOOKING = { id: 'p-off', name: 'Без Booking', timezone: 'Europe/Warsaw' };
/** 18:30 in Warsaw (winter time) on 2027-03-10: the ladder is at −30 % tonight. */
const NOW = new Date('2027-03-10T17:30:00.000Z');
const TODAY = '2027-03-10';

/** Lead time only (the manager's ladder), no occupancy, no gaps — the simplest picture. */
const LEAD_ONLY: LoweringSettings = {
  ...DEFAULT_LOWERING_SETTINGS,
  occupancy: { ...DEFAULT_LOWERING_SETTINGS.occupancy, mode: 'off' },
  gap: { ...DEFAULT_LOWERING_SETTINGS.gap, enabled: false },
};

type Stay = { checkIn: string; checkOut: string; status?: string };
type Pcts = { b: number; a: number };
const at = (ymd: string) => new Date(`${ymd}T12:00:00.000Z`);

function setup(
  opts: {
    env?: Record<string, unknown>;
    enabled?: boolean | null;
    settings?: LoweringSettings;
    stays?: Stay[];
    stored?: Record<string, Pcts>;
    typed?: string[];
    typedAirbnb?: string[];
    base?: number | null;
    min?: number | null;
    deals?: Partial<PropertyAirbnbDealsEntity> | null;
    busy?: boolean;
    sendThrows?: Error;
    failFirst?: boolean;
    /** Booking reads the first night back differently. */
    mismatchFirst?: boolean;
    /** Booking already shows every price sent: the plan has no changes. */
    bookingAlready?: boolean;
    /** The send job ends in this state. */
    jobState?: 'done' | 'failed';
    /** «Скидка» rows. */
    spans?: Array<{ dateFrom: string; dateTo: string; pct: number; channels: string[] }>;
    /** «Автоцены» adjustments left: night → pct. */
    autoStored?: Record<string, number>;
    /** The saved settings row as stored (bypasses `settings`). */
    rawSettings?: unknown;
    properties?: Array<{ id: string; name: string; timezone: string }>;
  } = {},
) {
  const values: Record<string, unknown> = {
    ZODOMUS_ENABLED: true,
    ZODOMUS_PROMOTIONS_ENABLED: true,
    ZODOMUS_PROMOTIONS_GUEST_PRICE_ENABLED: true,
    ZODOMUS_PROMOTIONS_BASE_PRICE_ENABLED: true,
    ZODOMUS_PROMOTIONS_LOWERING_ENABLED: true,
    ZODOMUS_PROMOTIONS_DRY_RUN: false,
    ZODOMUS_PROMOTIONS_PROPERTY_ALLOWLIST: PILOT.id,
    ...opts.env,
  };
  const cfg = new PricingConfig({ get: (k: string) => values[k] } as unknown as ConfigService);
  const pricing = {
    assertEnabled: jest.fn(() => {
      if (!cfg.flags.enabled) throw new ServiceUnavailableException('off');
    }),
    actor: jest.fn(async () => ({ ownerId: OWNER_ID, userId: OWNER.sub, label: 'Anna' })),
  };
  const stored = new Map<string, Pcts>(Object.entries(opts.stored ?? {}));
  const base = opts.base === undefined ? 100 : opts.base;
  const basePrice = {
    bookingSendBlock: jest.fn((p: { id: string }) => {
      if (p.id === OFF_BOOKING.id) return 'NOT_ON_BOOKING';
      if (cfg.flags.allowlist.size === 0 || !cfg.isInAllowlist(p.id)) return 'NOT_IN_PILOT';
      return cfg.flags.dryRun ? 'DRY_RUN' : null;
    }),
    nightsSource: jest.fn(async (_id: string, from: string, to: string) => {
      const m = new Map<string, number>();
      if (base != null) for (let d = from; d <= to; d = addDays(d, 1)) m.set(d, base);
      return { base: m, typed: new Set(opts.typed ?? []), typedAirbnb: new Set(opts.typedAirbnb ?? []) };
    }),
    bookingMarkup: jest.fn(async () => 0),
    airbnbMarkup: jest.fn(async () => 0),
    discountSpans: jest.fn(async () => opts.spans ?? []),
    bookingTargets: jest.fn(async (_id: string, from: string, to: string, auto?: ReadonlyMap<string, number>) => {
      const t = new Map<string, number>();
      if (base == null) return t;
      for (let d = from; d <= to; d = addDays(d, 1)) t.set(d, autoChannelPrice(base, auto?.get(d) ?? 0, 0, opts.min ?? null));
      return t;
    }),
  };
  const dates = {
    minPriceOf: jest.fn(async () => opts.min ?? null),
    runPricesAuto: jest.fn(async (_id: string, targets: Map<string, number>) => {
      if (opts.sendThrows) throw opts.sendThrows;
      if (opts.busy) return null;
      const changes = opts.bookingAlready ? [] : [...targets].map(([date, price]) => ({ date, price }));
      return {
        plan: { nights: changes.length, changes, skipped: {}, alreadyClosed: [] },
        ranges: changes.length ? [{ from: changes[0]!.date }] : [],
        job: changes.length
          ? {
              state: opts.jobState ?? 'done',
              sent: opts.failFirst ? Math.max(0, changes.length - 1) : changes.length,
              failed: opts.failFirst ? [{ dateFrom: changes[0]!.date, dateToExclusive: addDays(changes[0]!.date, 1), detail: 'x' }] : [],
              verify: { checked: changes.length, mismatched: opts.mismatchFirst ? [changes[0]!.date] : [] },
            }
          : null,
      };
    }),
  };
  const propertyService = {
    findAllByOwner: jest.fn(async () => opts.properties ?? [PILOT, OTHER, OFF_BOOKING]),
    getOwnerIdByPropertyId: jest.fn(async () => OWNER_ID),
  };
  const removeDates = async (w: { propertyId?: string; date: { _value: string[] | string; _type?: string } }) => {
    if (Array.isArray(w.date._value)) (w.date._value as string[]).forEach((d) => stored.delete(d));
  };
  const tx = {
    delete: jest.fn(removeDates),
    upsert: jest.fn(async (rows: Array<{ date: string; pctBooking: number; pctAirbnb: number }>) => {
      rows.forEach((r) => stored.set(r.date, { b: r.pctBooking, a: r.pctAirbnb }));
    }),
  };
  const dataSource = {
    transaction: jest.fn(async (work: (m: { getRepository: () => typeof tx }) => Promise<void>) => work({ getRepository: () => tx })),
  };
  let settingsRow: Partial<PricingLoweringSettingsEntity> | null =
    opts.enabled == null
      ? null
      : { ownerId: OWNER_ID, enabled: opts.enabled, settings: (opts.rawSettings as LoweringSettings | undefined) ?? opts.settings ?? LEAD_ONLY };
  const settingsRepo = {
    findOne: jest.fn(async () => settingsRow),
    find: jest.fn(async () => (settingsRow ? [settingsRow] : [])),
    upsert: jest.fn(async (r: Partial<PricingLoweringSettingsEntity>) => {
      settingsRow = { ...r };
    }),
  };
  const pricesRepo = {
    find: jest.fn(async ({ where }: { where: { propertyId: string | { _value: string[] } } }) =>
      where.propertyId !== PILOT.id && !(typeof where.propertyId === 'object' && where.propertyId._value.includes(PILOT.id))
        ? []
        : [...stored].map(([date, p]) => ({ propertyId: PILOT.id, date, pctBooking: p.b, pctAirbnb: p.a })),
    ),
    count: jest.fn(async ({ where }: { where: { propertyId: string | { _value: string[] } } }) =>
      where.propertyId === PILOT.id || (typeof where.propertyId === 'object' && where.propertyId._value.includes(PILOT.id)) ? stored.size : 0,
    ),
    delete: jest.fn(removeDates),
  };
  const runs: Array<Partial<PricingLoweringRunEntity>> = [];
  const runRepo = {
    insert: jest.fn(async (r: Partial<PricingLoweringRunEntity>) => {
      runs.push(r);
    }),
    find: jest.fn(async () => runs.map((r, i) => ({ id: `r${i}`, runAt: NOW, ...r }))),
    findOne: jest.fn(async ({ where }: { where: { propertyId: string } }) => [...runs].reverse().find((r) => r.propertyId === where.propertyId) ?? null),
    delete: jest.fn(async () => undefined),
  };
  const stays = (opts.stays ?? []).filter((s) => !['CANCELLED'].includes(s.status ?? 'CONFIRMED'));
  const qb = {
    select: () => qb,
    where: () => qb,
    andWhere: () => qb,
    getMany: jest.fn(async () => stays.map((s, i) => ({ id: `b${i}`, checkIn: at(s.checkIn), checkOut: at(s.checkOut) }))),
  };
  const bookingRepo = { createQueryBuilder: jest.fn(() => qb) };
  const dealsRepo = { findOne: jest.fn(async () => opts.deals ?? null) };
  const autoStored = new Map(Object.entries(opts.autoStored ?? {}));
  const autoRepo = {
    find: jest.fn(async () => [...autoStored].map(([date, pct]) => ({ propertyId: PILOT.id, date, pct }))),
    delete: jest.fn(async ({ date }: { date: { _value: string[] } }) => date._value.forEach((d) => autoStored.delete(d))),
  };
  const events = { emit: jest.fn() };
  const svc = new PricingLoweringService(
    cfg,
    pricing as unknown as PricingService,
    basePrice as unknown as PricingBasePriceService,
    dates as unknown as CalendarDatesService,
    propertyService as unknown as PropertyService,
    dataSource as unknown as DataSource,
    settingsRepo as unknown as Repository<PricingLoweringSettingsEntity>,
    pricesRepo as unknown as Repository<PropertyLoweringPriceEntity>,
    runRepo as unknown as Repository<PricingLoweringRunEntity>,
    bookingRepo as unknown as Repository<BookingEntity>,
    dealsRepo as unknown as Repository<PropertyAirbnbDealsEntity>,
    autoRepo as never,
    events as never,
  );
  return { svc, cfg, stored, runs, dates, basePrice, settingsRepo, pricesRepo, runRepo, dealsRepo, events, bookingRepo, autoStored, autoRepo, propertyService };
}

type S = ReturnType<typeof setup>;
const idle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};
const sentOf = (s: S, call = 0) => [...(s.dates.runPricesAuto.mock.calls[call]![1] as Map<string, number>)];
const LIVE = { ZODOMUS_PROMOTIONS_LOWERING_DRY_RUN: false };
const hour = (h: number, day = TODAY) => new Date(Date.parse(`${day}T${String(h).padStart(2, '0')}:30:00.000+01:00`));

beforeEach(() => {
  jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
});
afterEach(() => jest.useRealTimers());

describe('PricingLoweringService — switches', () => {
  it.each([
    ['the lowering flag', { ZODOMUS_PROMOTIONS_LOWERING_ENABLED: false }],
    ['«Базовая цена»', { ZODOMUS_PROMOTIONS_BASE_PRICE_ENABLED: false }],
    ['promotions', { ZODOMUS_PROMOTIONS_ENABLED: false }],
  ])('%s off: 503 on the page and the save, the hourly run reads nothing', async (_n, env) => {
    const s = setup({ env, enabled: true });
    await expect(s.svc.overview(OWNER)).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(s.svc.saveSettings(OWNER, { enabled: true, settings: LEAD_ONLY })).rejects.toBeInstanceOf(ServiceUnavailableException);
    await s.svc.tick(NOW);
    expect(s.settingsRepo.find).not.toHaveBeenCalled();
    expect(s.dates.runPricesAuto).not.toHaveBeenCalled();
  });

  it('«Только показывать» is the default; live needs both dry runs off', () => {
    expect(setup().svc.dryRun).toBe(true);
    expect(setup({ env: LIVE }).svc.dryRun).toBe(false);
    expect(setup({ env: { ...LIVE, ZODOMUS_PROMOTIONS_DRY_RUN: true } }).svc.dryRun).toBe(true);
  });

  it('loweringLive replaces «Автоцены» only while it really sends', () => {
    expect(setup().cfg.loweringLive).toBe(false);
    expect(setup({ env: LIVE }).cfg.loweringLive).toBe(true);
    expect(setup({ env: { ...LIVE, ZODOMUS_PROMOTIONS_LOWERING_ENABLED: false } }).cfg.loweringLive).toBe(false);
  });
});

describe('PricingLoweringService — page', () => {
  it('no saved row: the defaults, switched off; the plan is shown anyway', async () => {
    const s = setup({ enabled: null });
    const o = await s.svc.overview(OWNER);
    expect(o.saved).toMatchObject({ enabled: false, isDefault: true });
    expect(o.dryRun).toBe(true);
    const row = o.properties.find((p) => p.propertyId === PILOT.id)!;
    expect(row.block).toBeNull();
    // The plan is visible, but switched off nothing would be sent.
    expect(row.nights[0]).toMatchObject({ date: TODAY, pctBooking: -30 }); // default settings: −30 ladder, −10 month → capped −30
    expect(row.toSet).toBe(0);
  });

  it('pilot first, others listed with the reason and not computed', async () => {
    const s = setup({ enabled: true });
    const o = await s.svc.overview(OWNER);
    expect(o.properties.map((p) => [p.propertyId, p.block])).toEqual([
      [PILOT.id, null],
      [OTHER.id, 'NOT_IN_PILOT'],
      [OFF_BOOKING.id, 'NOT_ON_BOOKING'],
    ]);
    expect(s.basePrice.nightsSource).toHaveBeenCalledTimes(1);
  });

  it('the plan of the manager ladder at 18:30: tonight 70, tomorrow 85, then 90, then 100', async () => {
    const s = setup({ enabled: true });
    const row = (await s.svc.overview(OWNER)).properties[0]!;
    expect(row.at).toEqual({ day: TODAY, hour: 18 });
    expect(row.nights.slice(0, 5).map((n) => n.bookingAfter)).toEqual([70, 85, 90, 90, 100]);
    expect(row.toSet).toBe(4);
  });

  it('«как будет» at 08:00 of another day', async () => {
    const s = setup({ enabled: true });
    const row = (await s.svc.overview(OWNER, { day: '2027-03-12', hour: 8 })).properties[0]!;
    expect(row.nights[0]).toMatchObject({ date: '2027-03-12', pctBooking: -20 });
  });

  it('«как будет» outside today … +60 days: 400', async () => {
    const s = setup({ enabled: true });
    await expect(s.svc.overview(OWNER, { day: '2027-03-09', hour: 8 })).rejects.toBeInstanceOf(BadRequestException);
    await expect(s.svc.overview(OWNER, { day: '2027-05-15', hour: 8 })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('booked nights are left alone and count in the occupancy', async () => {
    const s = setup({ enabled: true, stays: [{ checkIn: TODAY, checkOut: '2027-03-12' }] });
    const row = (await s.svc.overview(OWNER)).properties[0]!;
    expect(row.nights.slice(0, 3).map((n) => n.status)).toEqual(['booked', 'booked', 'changed']);
  });

  it('an unknown property zone falls back to Warsaw', async () => {
    const s = setup({ enabled: true, properties: [{ ...PILOT, timezone: 'Mars/Base' }] });
    const row = (await s.svc.overview(OWNER)).properties[0]!;
    expect(row.timeZone).toBe('Europe/Warsaw');
    expect(row.at.hour).toBe(18);
  });

  it("Airbnb's own deal read from the table is counted in", async () => {
    const s = setup({ enabled: true, deals: { lastMinutePct: 10, lastMinuteDays: 5, earlyBirdPct: null, earlyBirdMonths: null } });
    const row = (await s.svc.overview(OWNER)).properties[0]!;
    expect(row.nights[0]).toMatchObject({ pctBooking: -30, pctAirbnb: -20 });
  });

  it('the Airbnb deals table missing: none counted, the page still works', async () => {
    const s = setup({ enabled: true });
    s.dealsRepo.findOne.mockRejectedValueOnce(new Error('relation does not exist'));
    const row = (await s.svc.overview(OWNER)).properties[0]!;
    expect(row.nights[0]!.pctAirbnb).toBe(-30);
  });
});

describe('PricingLoweringService — preview of settings not saved', () => {
  it('shows the plan as if switched on, saves and sends nothing', async () => {
    const s = setup({ enabled: false, env: LIVE });
    const draft = { ...LEAD_ONLY, limits: { ...LEAD_ONLY.limits, maxDiscountPct: 20 } };
    const row = (await s.svc.overview(OWNER, undefined, draft)).properties[0]!;
    expect(row.nights[0]).toMatchObject({ pctBooking: -20 });
    expect(row.toSet).toBe(4);
    expect(s.settingsRepo.upsert).not.toHaveBeenCalled();
    expect(s.dates.runPricesAuto).not.toHaveBeenCalled();
  });
  it('invalid draft: 400', async () => {
    const s = setup({ enabled: false });
    await expect(s.svc.overview(OWNER, undefined, { ...LEAD_ONLY, gap: { ...LEAD_ONLY.gap, maxNights: 9 } })).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('PricingLoweringService — saved settings that no longer pass', () => {
  it('treated as off, said on the page, and the stored nights go back to the standard', async () => {
    const s = setup({ enabled: true, env: LIVE, rawSettings: { ...LEAD_ONLY, limits: { ...LEAD_ONLY.limits, maxDiscountPct: 99 } }, stored: { [TODAY]: { b: -30, a: -30 } } });
    const o = await s.svc.overview(OWNER);
    expect(o.saved).toMatchObject({ enabled: false, broken: true });
    await s.svc.tick(hour(18));
    expect(s.stored.size).toBe(0);
  });
});

describe('PricingLoweringService — leftovers while not sending', () => {
  it('«Только показывать» with stored nights: the page says how many', async () => {
    const s = setup({ enabled: true, stored: { [TODAY]: { b: -30, a: -30 }, '2027-03-11': { b: -10, a: -10 } } });
    expect((await s.svc.overview(OWNER)).leftovers).toBe(2);
  });
  it('really sending: none reported', async () => {
    const s = setup({ enabled: true, env: LIVE, stored: { [TODAY]: { b: -30, a: -30 } } });
    expect((await s.svc.overview(OWNER)).leftovers).toBe(0);
  });
});

describe('PricingLoweringService — settings', () => {
  it('invalid settings: 400, nothing saved', async () => {
    const s = setup({ enabled: null, env: LIVE });
    const bad = { ...LEAD_ONLY, limits: { ...LEAD_ONLY.limits, maxDiscountPct: 90 } };
    await expect(s.svc.saveSettings(OWNER, { enabled: true, settings: bad })).rejects.toBeInstanceOf(BadRequestException);
    expect(s.settingsRepo.upsert).not.toHaveBeenCalled();
  });

  it('live: a change runs at once; the ladder is stored in order', async () => {
    const s = setup({ enabled: false, env: LIVE });
    const settings = { ...LEAD_ONLY, lead: { ...LEAD_ONLY.lead, ladder: [...LEAD_ONLY.lead.ladder].reverse() } };
    await s.svc.saveSettings(OWNER, { enabled: true, settings });
    await idle();
    expect((s.settingsRepo.upsert.mock.calls[0] as unknown as [{ settings: LoweringSettings }])[0].settings.lead.ladder[0]).toEqual({ kind: 'days', days: 3, pct: 10 });
    expect(s.dates.runPricesAuto).toHaveBeenCalledTimes(1);
  });

  it('live: the same settings again run nothing', async () => {
    const s = setup({ enabled: true, env: LIVE });
    await s.svc.saveSettings(OWNER, { enabled: true, settings: LEAD_ONLY });
    await idle();
    expect(s.dates.runPricesAuto).not.toHaveBeenCalled();
  });

  it('«Только показывать»: a save runs nothing', async () => {
    const s = setup({ enabled: false });
    await s.svc.saveSettings(OWNER, { enabled: true, settings: LEAD_ONLY });
    await idle();
    expect(s.dates.runPricesAuto).not.toHaveBeenCalled();
    expect(s.runs).toHaveLength(0);
  });

  it('the DTO takes the defaults and refuses what the service refuses', () => {
    expect(loweringSaveSchema.safeParse({ enabled: true, settings: DEFAULT_LOWERING_SETTINGS }).success).toBe(true);
    const twice = { ...LEAD_ONLY, lead: { ...LEAD_ONLY.lead, ladder: [{ kind: 'days', days: 3, pct: 5 }, { kind: 'days', days: 3, pct: 5 }] } };
    expect(loweringSaveSchema.safeParse({ enabled: true, settings: twice }).success).toBe(false);
    expect(loweringSaveSchema.safeParse({ enabled: true, settings: { ...LEAD_ONLY, extra: 1 } }).success).toBe(false);
  });
});

describe('PricingLoweringService — «Только показывать»', () => {
  it('journal row when the plan changes, nothing stored or sent', async () => {
    const s = setup({ enabled: true });
    await s.svc.tick(hour(18));
    expect(s.dates.runPricesAuto).not.toHaveBeenCalled();
    expect(s.stored.size).toBe(0);
    expect(s.runs).toHaveLength(1);
    expect(s.runs[0]).toMatchObject({ propertyId: PILOT.id, dryRun: true });
    expect((s.runs[0]!.nights as Array<{ date: string }>).map((n) => n.date)).toEqual(['2027-03-10', '2027-03-11', '2027-03-12', '2027-03-13']);
  });

  it('the same plan the next hour: no new row; a new step: a new row', async () => {
    const s = setup({ enabled: true });
    await s.svc.tick(hour(18));
    await s.svc.tick(hour(18)); // same hour: not run at all
    await s.svc.tick(hour(19));
    expect(s.runs).toHaveLength(1);
    await s.svc.tick(hour(8, '2027-03-11'));
    expect(s.runs).toHaveLength(2);
  });

  it('switched off with nothing planned before: no row', async () => {
    const s = setup({ enabled: false });
    await s.svc.tick(hour(18));
    expect(s.runs).toHaveLength(0);
  });
});

describe('PricingLoweringService — live', () => {
  it('sends the changed nights to Booking, stores them, tells Airbnb, writes the journal', async () => {
    const s = setup({ enabled: true, env: LIVE });
    await s.svc.tick(hour(18));
    expect(sentOf(s)).toEqual([
      ['2027-03-10', 70],
      ['2027-03-11', 85],
      ['2027-03-12', 90],
      ['2027-03-13', 90],
    ]);
    expect(Object.fromEntries(s.stored)).toEqual({
      '2027-03-10': { b: -30, a: -30 },
      '2027-03-11': { b: -15, a: -15 },
      '2027-03-12': { b: -10, a: -10 },
      '2027-03-13': { b: -10, a: -10 },
    });
    expect(s.events.emit).toHaveBeenCalledWith(AIRBNB_OWN_PRICES_CHANGED, { propertyId: PILOT.id, from: '2027-03-10', to: '2027-03-13' });
    expect(s.runs[0]).toMatchObject({ dryRun: false, result: { changed: 4, cleared: 0, sent: 1, failed: 0 } });
  });

  it('nothing changed the next hour: no request, no row', async () => {
    const s = setup({ enabled: true, env: LIVE });
    await s.svc.tick(hour(18));
    await s.svc.tick(hour(19));
    expect(s.dates.runPricesAuto).toHaveBeenCalledTimes(1);
    expect(s.runs).toHaveLength(1);
  });

  it('the same day: only the nights whose step changed go out', async () => {
    const s = setup({ enabled: true, env: LIVE, settings: { ...LEAD_ONLY, lead: { ...LEAD_ONLY.lead, ladder: [...LEAD_ONLY.lead.ladder, { kind: 'hour', hour: 20, pct: 5 }] } } });
    await s.svc.tick(hour(18));
    await s.svc.tick(hour(20));
    // Tonight −30 → −35 would pass the limit (30): unchanged. Nothing else moved.
    expect(s.dates.runPricesAuto).toHaveBeenCalledTimes(1);
    const t = setup({ enabled: true, env: LIVE, settings: { ...LEAD_ONLY, limits: { ...LEAD_ONLY.limits, maxDiscountPct: 40 }, lead: { ...LEAD_ONLY.lead, ladder: [...LEAD_ONLY.lead.ladder, { kind: 'hour', hour: 20, pct: 5 }] } } });
    await t.svc.tick(hour(18));
    await t.svc.tick(hour(20));
    expect(sentOf(t, 1)).toEqual([['2027-03-10', 65]]);
  });

  it('the next morning: only the nights whose step changed go out', async () => {
    const s = setup({ enabled: true, env: LIVE });
    await s.svc.tick(hour(18));
    await s.svc.tick(hour(8, '2027-03-11'));
    // 11th: −15 → −20 (08:00); 12th: −10 → −15 (1 day); 14th: new −10 (3 days); 13th unchanged.
    expect(sentOf(s, 1)).toEqual([
      ['2027-03-11', 80],
      ['2027-03-12', 85],
      ['2027-03-14', 90],
    ]);
  });

  it('03:00 local: every night with a percent is checked against Booking once a day', async () => {
    const s = setup({ enabled: true, env: LIVE });
    await s.svc.tick(hour(18));
    await s.svc.tick(hour(3, '2027-03-11'));
    // 11th −15 (unchanged, checked), 12th −15, 13th −10 (unchanged, checked), 14th new −10.
    expect(sentOf(s, 1)).toEqual([
      ['2027-03-11', 85],
      ['2027-03-12', 85],
      ['2027-03-13', 90],
      ['2027-03-14', 90],
    ]);
    // The same hour again (half an hour later): not checked twice.
    await s.svc.tick(new Date(hour(3, '2027-03-11').getTime() + 30 * 60_000));
    expect(s.dates.runPricesAuto).toHaveBeenCalledTimes(2);
  });

  it('a start alone checks nothing: stored nights unchanged → no request at all', async () => {
    const s = setup({ enabled: true, env: LIVE, stored: { '2027-03-10': { b: -30, a: -30 }, '2027-03-11': { b: -15, a: -15 }, '2027-03-12': { b: -10, a: -10 }, '2027-03-13': { b: -10, a: -10 } } });
    await s.svc.tick(hour(18));
    expect(s.dates.runPricesAuto).not.toHaveBeenCalled();
    expect(s.runs).toHaveLength(0);
  });

  it('the daily check that finds Booking right: no Airbnb request, no journal row', async () => {
    const s = setup({ enabled: true, env: LIVE, bookingAlready: true, stored: { '2027-03-10': { b: -15, a: -15 }, '2027-03-11': { b: -15, a: -15 }, '2027-03-12': { b: -10, a: -10 }, '2027-03-13': { b: -10, a: -10 } } });
    await s.svc.tick(hour(3));
    expect(s.dates.runPricesAuto).toHaveBeenCalledTimes(1);
    expect(s.events.emit).not.toHaveBeenCalled();
    expect(s.runs).toHaveLength(0);
  });

  it('the daily check that corrected Booking: Airbnb is told about those nights only', async () => {
    const s = setup({ enabled: true, env: LIVE, stored: { '2027-03-10': { b: -15, a: -15 }, '2027-03-11': { b: -15, a: -15 }, '2027-03-12': { b: -10, a: -10 }, '2027-03-13': { b: -10, a: -10 } } });
    s.dates.runPricesAuto.mockImplementationOnce(async () => ({
      plan: { nights: 1, changes: [{ date: '2027-03-11', price: 85 }], skipped: {}, alreadyClosed: [] },
      ranges: [{ from: '2027-03-11' }],
      job: { state: 'done', failed: [], verify: { checked: 1, mismatched: [] } },
    }) as never);
    await s.svc.tick(hour(3));
    expect(s.events.emit).toHaveBeenCalledWith(AIRBNB_OWN_PRICES_CHANGED, { propertyId: PILOT.id, from: '2027-03-11', to: '2027-03-11' });
  });

  it('takes over nights «Автоцены» left an adjustment on: sent at our price, the adjustment removed', async () => {
    const s = setup({ enabled: true, env: LIVE, autoStored: { '2027-03-20': -10, '2027-03-11': -5 } });
    await s.svc.tick(hour(18));
    expect(sentOf(s)).toEqual([
      ['2027-03-10', 70],
      ['2027-03-11', 85],
      ['2027-03-12', 90],
      ['2027-03-13', 90],
      ['2027-03-20', 100],
    ]);
    expect(s.autoStored.size).toBe(0);
  });

  it('a night Booking keeps refusing: three tries, then once a day; its Airbnb part goes on meanwhile', async () => {
    const s = setup({ enabled: true, env: LIVE, failFirst: true });
    await s.svc.tick(hour(18)); // try 1
    await s.svc.tick(hour(19)); // try 2
    await s.svc.tick(hour(20)); // try 3
    // The Booking part was never taken; the Airbnb part went with the first try.
    expect(s.stored.get(TODAY)).toEqual({ b: 0, a: -30 });
    expect(s.dates.runPricesAuto).toHaveBeenCalledTimes(3);
    const rows = s.runs.length;
    await s.svc.tick(hour(21)); // waits: no request, no journal row
    await s.svc.tick(hour(22));
    expect(s.dates.runPricesAuto).toHaveBeenCalledTimes(3);
    expect(s.runs).toHaveLength(rows);
  });

  it('a job failed because Booking refused its only range: the night is counted, the property does not pause', async () => {
    const s = setup({ enabled: true, env: LIVE, failFirst: true, jobState: 'failed' });
    await s.svc.tick(hour(18));
    expect(s.runs[0]!.result).toMatchObject({ error: 'JOB_FAILED', failed: 1 });
    // The other nights were not sent (not their fault): tried again at once, not paused.
    await s.svc.tick(hour(19));
    expect(s.dates.runPricesAuto).toHaveBeenCalledTimes(2);
  });

  it('a night refused again and again on its way back to the standard waits too (no request every 30 min)', async () => {
    const s = setup({ enabled: false, env: LIVE, failFirst: true, stored: { [TODAY]: { b: -10, a: -10 } } });
    for (const h of [18, 19, 20, 21, 22]) await s.svc.tick(hour(h));
    expect(s.dates.runPricesAuto).toHaveBeenCalledTimes(3);
  });

  it('«Автоцены» nights that all wait do not start a full check every 30 min', async () => {
    const s = setup({ env: LIVE, failFirst: true, autoStored: { [TODAY]: -10 } });
    s.settingsRepo.find.mockResolvedValue([] as never);
    (s.autoRepo as unknown as { createQueryBuilder: jest.Mock }).createQueryBuilder = jest.fn(() => ({
      select: () => ({ where: () => ({ getRawMany: async () => [{ propertyId: PILOT.id }] }) }),
    }));
    for (const h of [18, 19, 20, 21, 22]) await s.svc.tick(hour(h));
    expect(s.dates.runPricesAuto).toHaveBeenCalledTimes(3);
    expect(s.autoStored.size).toBe(1);
  });

  it('a check that only corrected Booking is in the journal', async () => {
    const s = setup({ enabled: true, env: LIVE, stored: { '2027-03-10': { b: -15, a: -15 }, '2027-03-11': { b: -15, a: -15 }, '2027-03-12': { b: -10, a: -10 }, '2027-03-13': { b: -10, a: -10 } } });
    await s.svc.tick(hour(3));
    expect(s.runs).toHaveLength(1);
    expect(s.runs[0]!.nights).toEqual([]);
  });

  it('the daily check also runs later in the window when 03:00 was missed (busy)', async () => {
    const s = setup({ enabled: true, env: LIVE, busy: true, stored: { '2027-03-10': { b: -15, a: -15 }, '2027-03-11': { b: -15, a: -15 }, '2027-03-12': { b: -10, a: -10 }, '2027-03-13': { b: -10, a: -10 } } });
    await s.svc.tick(hour(3));
    await s.svc.tick(hour(4));
    expect(s.dates.runPricesAuto).toHaveBeenCalledTimes(2);
    await s.svc.tick(hour(7)); // past the window: unchanged nights are not sent
    expect(s.dates.runPricesAuto).toHaveBeenCalledTimes(2);
  });

  it('every range refused again after two pauses: now it is the nights - counted, no more pauses', async () => {
    const s = setup({ enabled: true, env: LIVE });
    const allRefused = async (_id: string, targets: Map<string, number>) => {
      const changes = [...targets].map(([date, price]) => ({ date, price }));
      const ranges = changes.map((c) => ({ dateFrom: c.date, dateToExclusive: addDays(c.date, 1) }));
      return {
        plan: { nights: changes.length, changes, skipped: {}, alreadyClosed: [] },
        ranges,
        job: { state: 'stopped', sent: 0, failed: ranges.slice(0, 3).map((r) => ({ ...r, detail: '400' })), verify: null },
      } as never;
    };
    s.dates.runPricesAuto.mockImplementation(allRefused);
    const at = (min: number) => new Date(hour(18).getTime() + min * 60_000);
    await s.svc.tick(at(0)); // pause 1 h
    await s.svc.tick(at(60)); // pause 2 h
    await s.svc.tick(at(180)); // third time: the nights are counted
    expect(s.runs[2]!.result).toMatchObject({ failed: 3 });
    await s.svc.tick(at(210)); // not paused: the next run goes
    expect(s.dates.runPricesAuto).toHaveBeenCalledTimes(4);
  });

  it('a stopped job: the ranges written before the stop are taken, the untried ones go again uncounted', async () => {
    const s = setup({ enabled: true, env: LIVE });
    s.dates.runPricesAuto.mockImplementationOnce(async (_id: string, targets: Map<string, number>) => {
      const changes = [...targets].map(([date, price]) => ({ date, price }));
      const ranges = changes.map((c) => ({ dateFrom: c.date, dateToExclusive: addDays(c.date, 1) }));
      // 10th written, 11th-13th... the 11th, 12th, 13th refused → stopped; nothing after.
      return {
        plan: { nights: changes.length, changes, skipped: {}, alreadyClosed: [] },
        ranges,
        job: { state: 'stopped', sent: 1, failed: ranges.slice(1, 4).map((r) => ({ ...r, detail: '400' })), verify: { checked: 1, mismatched: [] } },
      } as never;
    });
    await s.svc.tick(hour(18));
    expect(s.stored.get(TODAY)).toEqual({ b: -30, a: -30 });
    expect(s.stored.get('2027-03-11')).toEqual({ b: 0, a: -15 });
    expect(s.runs[0]!.result).toMatchObject({ error: 'JOB_STOPPED', failed: 3, held: 3 });
  });

  it('a night refused on its way back to the standard is sent again next run though its percent stays 0', async () => {
    const s = setup({ enabled: true, env: LIVE, stored: { [TODAY]: { b: -10, a: -10 } } });
    s.dates.runPricesAuto.mockImplementationOnce(async () => ({
      plan: { nights: 1, changes: [{ date: TODAY, price: 70 }], skipped: {}, alreadyClosed: [] },
      ranges: [{ dateFrom: TODAY, dateToExclusive: '2027-03-11' }],
      job: { state: 'done', sent: 1, failed: [], verify: { checked: 1, mismatched: [TODAY] } },
    }) as never);
    await s.svc.tick(hour(18)); // −10 → −30: read back differently
    expect(s.stored.get(TODAY)).toEqual({ b: -10, a: -30 });
    await s.svc.saveSettings(OWNER, { enabled: false, settings: LEAD_ONLY });
    await idle(); // −10 → 0 goes (and is taken)
    expect(s.stored.has(TODAY)).toBe(false);
    const calls = s.dates.runPricesAuto.mock.calls.length;
    await s.svc.tick(hour(19)); // nothing doubtful left: no request
    expect(s.dates.runPricesAuto).toHaveBeenCalledTimes(calls);
  });

  it('a doubtful night with an unchanged percent is sent again in the next run', async () => {
    const s = setup({ enabled: true, env: LIVE, mismatchFirst: true });
    await s.svc.tick(hour(18));
    // Same plan an hour later: the 10th (−30, Booking read back differently) goes again on its own.
    await s.svc.tick(hour(19));
    expect(sentOf(s, 1).map(([d]) => d)).toEqual([TODAY]);
  });

  it('paused: Booking is not asked, the pause holds, the Airbnb parts still go', async () => {
    const s = setup({ enabled: true, env: LIVE, sendThrows: new Error('Zodomus 503') });
    await s.svc.tick(hour(18)); // throws → paused 1 h
    expect(s.stored.get(TODAY)).toEqual({ b: 0, a: -30 });
    s.dealsRepo.findOne.mockResolvedValue({ lastMinutePct: 25, lastMinuteDays: 5, earlyBirdPct: null, earlyBirdMonths: null } as never);
    (s.events.emit as jest.Mock).mockClear();
    await s.svc.tick(new Date(hour(18).getTime() + 30 * 60_000));
    expect(s.dates.runPricesAuto).toHaveBeenCalledTimes(1);
    expect(s.stored.get(TODAY)).toEqual({ b: 0, a: -5 });
    expect(s.events.emit).toHaveBeenCalledWith(AIRBNB_OWN_PRICES_CHANGED, expect.objectContaining({ from: TODAY }));
    // Still paused: half an hour later Booking is not asked either.
    await s.svc.tick(new Date(hour(18).getTime() + 45 * 60_000));
    expect(s.dates.runPricesAuto).toHaveBeenCalledTimes(1);
  });

  it('a waiting night that goes back to the standard does not wait', async () => {
    const s = setup({ enabled: true, env: LIVE, failFirst: true, stored: { [TODAY]: { b: -10, a: -10 } } });
    for (const h of [18, 19, 20, 21]) await s.svc.tick(hour(h));
    expect(s.stored.get(TODAY)).toEqual({ b: -10, a: -30 }); // waiting: Booking part kept
    await s.svc.saveSettings(OWNER, { enabled: false, settings: LEAD_ONLY });
    await idle();
    expect(sentOf(s, s.dates.runPricesAuto.mock.calls.length - 1).map(([d]) => d)).toContain(TODAY);
  });

  it('saving the settings lifts the wait of refused nights', async () => {
    const s = setup({ enabled: true, env: LIVE, failFirst: true });
    for (const h of [18, 19, 20]) await s.svc.tick(hour(h));
    const settings = { ...LEAD_ONLY, limits: { ...LEAD_ONLY.limits, maxDiscountPct: 40 } };
    await s.svc.saveSettings(OWNER, { enabled: true, settings });
    await idle();
    expect(s.dates.runPricesAuto).toHaveBeenCalledTimes(4);
  });

  it('a run that fails as a whole pauses the property (1 h, then 2 h), nights are not counted', async () => {
    const s = setup({ enabled: true, env: LIVE, sendThrows: new Error('Zodomus 503') });
    const at = (min: number) => new Date(hour(18).getTime() + min * 60_000);
    await s.svc.tick(at(0)); // fails → pause 1 h
    await s.svc.tick(at(30)); // paused
    await s.svc.tick(at(60)); // fails → pause 2 h
    await s.svc.tick(at(90)); // paused
    await s.svc.tick(at(150)); // paused
    expect(s.dates.runPricesAuto).toHaveBeenCalledTimes(2);
    await s.svc.tick(at(180)); // tries again
    expect(s.dates.runPricesAuto).toHaveBeenCalledTimes(3);
  });

  it('every range refused: Zodomus is failing - the property pauses, only the Airbnb parts are stored', async () => {
    const s = setup({ enabled: true, env: LIVE });
    s.dates.runPricesAuto.mockImplementationOnce(async (_id: string, targets: Map<string, number>) => {
      const changes = [...targets].map(([date, price]) => ({ date, price }));
      return {
        plan: { nights: changes.length, changes, skipped: {}, alreadyClosed: [] },
        ranges: changes.map((c) => ({ dateFrom: c.date, dateToExclusive: addDays(c.date, 1) })),
        job: {
          state: 'stopped',
          sent: 0,
          failed: changes.slice(0, 3).map((c) => ({ dateFrom: c.date, dateToExclusive: addDays(c.date, 1), detail: '503' })),
          verify: null,
        },
      } as never;
    });
    await s.svc.tick(hour(18));
    expect([...s.stored.values()].every((p) => p.b === 0 && p.a < 0)).toBe(true);
    expect(s.runs[0]!.result).toMatchObject({ error: 'JOB_STOPPED', failed: 0 });
    await s.svc.tick(new Date(hour(18).getTime() + 30 * 60_000));
    expect(s.dates.runPricesAuto).toHaveBeenCalledTimes(1);
  });

  it('runs the owners whose «Автоцены» nights are left even without lowering settings', async () => {
    const s = setup({ env: LIVE, autoStored: { '2027-03-20': -10 } });
    s.settingsRepo.find.mockResolvedValue([] as never);
    (s.autoRepo as unknown as { createQueryBuilder: jest.Mock }).createQueryBuilder = jest.fn(() => ({
      select: () => ({ where: () => ({ getRawMany: async () => [{ propertyId: PILOT.id }] }) }),
    }));
    await s.svc.tick(hour(18));
    expect(sentOf(s)).toEqual([['2027-03-20', 100]]);
    expect(s.autoStored.size).toBe(0);
  });

  it('«busy» does not count as a failure of the nights', async () => {
    const s = setup({ enabled: true, env: LIVE, busy: true });
    for (const h of [18, 19, 20, 21]) await s.svc.tick(hour(h));
    expect(s.dates.runPricesAuto).toHaveBeenCalledTimes(4);
  });

  it('a night read back differently keeps its Booking percent and goes again', async () => {
    const s = setup({ enabled: true, env: LIVE, mismatchFirst: true });
    await s.svc.tick(hour(18));
    expect(s.stored.get(TODAY)).toEqual({ b: 0, a: -30 });
    expect(s.stored.size).toBe(4);
    await s.svc.tick(hour(19));
    expect(sentOf(s, 1).map(([d]) => d)).toEqual(['2027-03-10']);
  });

  it('«Скидка» on the night is counted inside the limit', async () => {
    const s = setup({ enabled: true, env: LIVE, spans: [{ dateFrom: TODAY, dateTo: TODAY, pct: 10, channels: ['booking'] }] });
    await s.svc.tick(hour(18));
    expect(s.stored.get(TODAY)).toEqual({ b: -20, a: -30 });
  });

  it('runs every half hour', async () => {
    const s = setup({ enabled: true });
    await s.svc.tick(new Date('2027-03-10T17:05:00Z'));
    await s.svc.tick(new Date('2027-03-10T17:20:00Z'));
    await s.svc.tick(new Date('2027-03-10T17:35:00Z'));
    expect(s.settingsRepo.find).toHaveBeenCalledTimes(2);
  });

  it('a night booked meanwhile goes back to the standard price in RentAI', async () => {
    const s = setup({ enabled: true, env: LIVE, stored: { '2027-03-10': { b: -30, a: -30 } }, stays: [{ checkIn: TODAY, checkOut: '2027-03-11' }] });
    await s.svc.tick(hour(18));
    expect(s.stored.has('2027-03-10')).toBe(false);
    expect(s.runs[0]!.result).toMatchObject({ cleared: 1 });
  });

  it('busy: the Booking parts are not stored (they go next time), the Airbnb parts go on', async () => {
    const s = setup({ enabled: true, env: LIVE, busy: true });
    await s.svc.tick(hour(18));
    expect([...s.stored.values()].every((p) => p.b === 0)).toBe(true);
    expect(s.runs[0]!.result).toMatchObject({ error: 'BUSY' });
    await s.svc.tick(hour(19));
    expect(s.dates.runPricesAuto).toHaveBeenCalledTimes(2);
  });

  it('Booking failing one night: its Booking percent is not stored and it goes again', async () => {
    const s = setup({ enabled: true, env: LIVE, failFirst: true });
    await s.svc.tick(hour(18));
    expect(s.stored.get(TODAY)).toEqual({ b: 0, a: -30 });
    expect(s.stored.get('2027-03-11')).toEqual({ b: -15, a: -15 });
    expect(s.runs[0]!.result).toMatchObject({ failed: 1 });
    await s.svc.tick(hour(19));
    expect(sentOf(s, 1).map(([d]) => d)).toEqual(['2027-03-10']);
  });

  it('a send that throws: no Booking percent stored, error in the journal', async () => {
    const s = setup({ enabled: true, env: LIVE, sendThrows: new Error('Zodomus 500') });
    await s.svc.tick(hour(18));
    expect([...s.stored.values()].every((p) => p.b === 0)).toBe(true);
    expect(s.runs[0]!.result).toMatchObject({ error: 'Zodomus 500' });
  });

  it('switched off: every stored night goes back to the standard price', async () => {
    const s = setup({ enabled: false, env: LIVE, stored: { '2027-03-10': { b: -30, a: -30 }, '2027-03-11': { b: -15, a: -15 } } });
    await s.svc.tick(hour(18));
    expect(sentOf(s)).toEqual([
      ['2027-03-10', 100],
      ['2027-03-11', 100],
    ]);
    expect(s.stored.size).toBe(0);
    expect(s.events.emit).toHaveBeenCalled();
  });

  it('only the Airbnb percent changed: Booking is not asked, Airbnb is told', async () => {
    const s = setup({
      enabled: true,
      env: LIVE,
      settings: { ...LEAD_ONLY, lead: { ...LEAD_ONLY.lead, ladder: [{ kind: 'days', days: 1, pct: 10 }] } },
      stored: { '2027-03-10': { b: -10, a: -10 }, '2027-03-11': { b: -10, a: -10 } },
    });
    await s.svc.tick(hour(17)); // nothing changed: no request
    expect(s.dates.runPricesAuto).not.toHaveBeenCalled();
    s.dealsRepo.findOne.mockResolvedValue({ lastMinutePct: 25, lastMinuteDays: 5, earlyBirdPct: null, earlyBirdMonths: null } as never);
    (s.events.emit as jest.Mock).mockClear();
    await s.svc.tick(hour(18));
    expect(s.dates.runPricesAuto).not.toHaveBeenCalled();
    expect(s.stored.get('2027-03-10')).toEqual({ b: -10, a: -5 });
    expect(s.events.emit).toHaveBeenCalledWith(AIRBNB_OWN_PRICES_CHANGED, { propertyId: PILOT.id, from: '2027-03-10', to: '2027-03-11' });
  });

  it('a property out of the pilot with nothing stored: no reads at all', async () => {
    const s = setup({ enabled: true, env: LIVE });
    await s.svc.runOne(OTHER as never, { enabled: true, settings: LEAD_ONLY, isDefault: false }, NOW);
    expect(s.basePrice.nightsSource).not.toHaveBeenCalled();
  });

  it('left the pilot with stored nights: taken off in RentAI only, nothing sent', async () => {
    const s = setup({ enabled: true, env: { ...LIVE, ZODOMUS_PROMOTIONS_PROPERTY_ALLOWLIST: 'someone-else' }, stored: { '2027-03-10': { b: -30, a: -30 } } });
    await s.svc.runOne(PILOT as never, { enabled: true, settings: LEAD_ONLY, isDefault: false }, NOW);
    expect(s.dates.runPricesAuto).not.toHaveBeenCalled();
    expect(s.stored.size).toBe(0);
    expect(s.runs[0]!.result).toMatchObject({ error: 'NOT_IN_PILOT' });
  });

  it('the hourly run never throws out of the timer', async () => {
    const s = setup({ enabled: true, env: LIVE });
    s.settingsRepo.find.mockRejectedValueOnce(new Error('db down'));
    await expect(s.svc.tick(hour(18))).resolves.toBeUndefined();
  });

  it('one failing property does not stop the others', async () => {
    const s = setup({ enabled: true, env: { ...LIVE, ZODOMUS_PROMOTIONS_PROPERTY_ALLOWLIST: `${PILOT.id},${OTHER.id}` }, properties: [OTHER, PILOT] });
    s.basePrice.nightsSource.mockRejectedValueOnce(new Error('boom'));
    await s.svc.tick(hour(18));
    expect(s.dates.runPricesAuto).toHaveBeenCalledTimes(1);
  });
});
