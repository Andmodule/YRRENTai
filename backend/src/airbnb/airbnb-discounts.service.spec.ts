import { ForbiddenException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { QueryFailedError } from 'typeorm';
import { AIRBNB_PILOT_PAIRS } from '../integrations/zodomus/airbnb/airbnb-pilot.util';
import { PropertyAirbnbDealsEntity } from '../pricing/entities/property-airbnb-deals.entity';
import { PropertyChannelProfileEntity } from '../pricing/entities/property-channel-profile.entity';
import { ZodomusModule } from '../integrations/zodomus/zodomus.module';
import { ZODOMUS_CLIENT } from '../integrations/zodomus/zodomus.tokens';
import { AirbnbModule } from './airbnb.module';
import { AirbnbDiscountsService } from './airbnb-discounts.service';

const PARK = '0a240ac8-46a3-4a1b-aa09-359b1b560531';
const PARK_LISTING = '859458401639089947';
const USER = { sub: 'u1', role: 'MANAGER' } as never;
const ON = {
  ZODOMUS_AIRBNB_ENABLED: true,
  ZODOMUS_PROMOTIONS_ENABLED: true,
  ZODOMUS_PROMOTIONS_GUEST_PRICE_ENABLED: true,
  ZODOMUS_AIRBNB_READ_DISCOUNTS_ENABLED: true,
  ZODOMUS_PROMOTIONS_AIRBNB_DEALS_ENABLED: true,
};
const good = (rules: unknown[] = [{ ruleType: 'STAYED_AT_LEAST_X_DAYS', thresholdOne: 7, priceChange: -10, priceChangeType: 'PERCENT' }]) => ({
  response: { defaultPricingRules: rules },
});

function setup(env: Record<string, unknown> = {}, opts: { connected?: string[]; listingId?: string; client?: null } = {}) {
  const store = new Map<string, any>();
  const connected = opts.connected ?? [PARK];
  const reads = {
    findOne: jest.fn(async ({ where }: any) => store.get(where.propertyId) ?? null),
    create: jest.fn((x: any) => ({ ...x })),
    save: jest.fn(async (x: any) => (store.set(x.propertyId, { ...x }), x)),
  };
  const listings = {
    findOne: jest.fn(async ({ where }: any) => {
      const own = AIRBNB_PILOT_PAIRS.find((p) => p.propertyId === where.propertyId);
      return connected.includes(where.propertyId) ? { listingId: opts.listingId ?? own?.listingId, activatedAt: new Date() } : null;
    }),
  };
  const profile = { upsert: jest.fn(async () => undefined) };
  const deals = { upsert: jest.fn(async () => undefined) };
  const dataSource = {
    transaction: jest.fn((fn: any) =>
      fn({ getRepository: (e: unknown) => (e === PropertyChannelProfileEntity ? profile : e === PropertyAirbnbDealsEntity ? deals : reads) }),
    ),
  };
  const client = { get: jest.fn(async (): Promise<unknown> => good()), post: jest.fn() };
  const property = { findOneForUser: jest.fn(async (id: string) => ({ id })) };
  const vars: Record<string, unknown> = { ...ON, ...env };
  const svc = new AirbnbDiscountsService(
    { get: (k: string) => vars[k] } as never, property as never, dataSource as never, reads as never, listings as never,
    (opts.client === null ? null : client) as never,
  );
  return { svc, store, reads, listings, profile, deals, client, property, dataSource };
}

describe('AirbnbDiscountsService', () => {
  it.each(['ZODOMUS_AIRBNB_ENABLED', 'ZODOMUS_PROMOTIONS_ENABLED', 'ZODOMUS_PROMOTIONS_GUEST_PRICE_ENABLED', 'ZODOMUS_AIRBNB_READ_DISCOUNTS_ENABLED'])(
    '%s off → nothing read, view says off, button 503',
    async (key) => {
      const s = setup({ [key]: false });
      await s.svc.tick();
      expect(await s.svc.view(USER, PARK)).toMatchObject({ enabled: false, available: false });
      await expect(s.svc.readNow(USER, PARK)).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(s.client.get).not.toHaveBeenCalled();
      expect(s.reads.findOne).not.toHaveBeenCalled();
    },
  );

  it('no Zodomus client → off', () => expect(setup({}, { client: null }).svc.enabled).toBe(false));

  it('dry run is the default: read and stored, the settings are untouched; GET only, the pilot listing', async () => {
    const s = setup();
    const v = await s.svc.readNow(USER, PARK);
    expect(s.client.get).toHaveBeenCalledWith('/airbnb-pricing-settings', { propertyId: PARK_LISTING, pnaModel: 'STANDARD' });
    expect(v).toMatchObject({ dryRun: true, weeklyPct: 10, monthlyPct: null, appliedAt: null, error: null });
    expect(v.readAt).not.toBeNull();
    expect(s.dataSource.transaction).not.toHaveBeenCalled();
    expect(s.client.post).not.toHaveBeenCalled();
  });

  it('dry run off: fills in only the discount fields of the Airbnb profile and the deals', async () => {
    const s = setup({ ZODOMUS_AIRBNB_READ_DISCOUNTS_DRY_RUN: false });
    const v = await s.svc.readNow(USER, PARK);
    expect(s.profile.upsert).toHaveBeenCalledWith(
      { propertyId: PARK, channel: 'airbnb', weeklyPct: 10, monthlyPct: null, stayDiscounts: null }, ['propertyId', 'channel']);
    expect(s.deals.upsert).toHaveBeenCalledWith(
      { propertyId: PARK, lastMinutePct: null, lastMinuteDays: null, earlyBirdPct: null, earlyBirdMonths: null }, ['propertyId']);
    expect(v.appliedAt).not.toBeNull();
  });

  it('a length-of-stay discount alone: shown, filled in, and it is not «no discounts»', async () => {
    const s = setup({ ZODOMUS_AIRBNB_READ_DISCOUNTS_DRY_RUN: false });
    s.client.get.mockResolvedValue(good([{ ruleType: 'STAYED_AT_LEAST_X_DAYS', thresholdOne: 3, priceChange: -10, priceChangeType: 'PERCENT' }]));
    const v = await s.svc.readNow(USER, PARK);
    expect(v).toMatchObject({ stayDiscounts: [{ nights: 3, pct: 10 }], other: [], weeklyPct: null });
    expect(v.appliedAt).toBe(v.readAt);
    expect(s.profile.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ stayDiscounts: [{ nights: 3, pct: 10 }], weeklyPct: null }), ['propertyId', 'channel']);
  });

  it('dry run off, deals flag off: its table is not touched', async () => {
    const s = setup({ ZODOMUS_AIRBNB_READ_DISCOUNTS_DRY_RUN: false, ZODOMUS_PROMOTIONS_AIRBNB_DEALS_ENABLED: false });
    await s.svc.readNow(USER, PARK);
    expect(s.profile.upsert).toHaveBeenCalled();
    expect(s.deals.upsert).not.toHaveBeenCalled();
  });

  it('an unknown rule: shown, nothing filled in even with dry run off', async () => {
    const s = setup({ ZODOMUS_AIRBNB_READ_DISCOUNTS_DRY_RUN: false });
    s.client.get.mockResolvedValue(good([{ ruleType: 'NEW_RULE', thresholdOne: 1, priceChange: -5, priceChangeType: 'PERCENT' }]));
    const v = await s.svc.readNow(USER, PARK);
    expect(v).toMatchObject({ other: [expect.stringContaining('NEW_RULE')], appliedAt: null });
    expect(s.dataSource.transaction).not.toHaveBeenCalled();
  });

  it('an empty list wipes hand-typed values never, values RentAI filled in itself — yes', async () => {
    const s = setup({ ZODOMUS_AIRBNB_READ_DISCOUNTS_DRY_RUN: false });
    s.client.get.mockResolvedValue(good([]));
    expect(await s.svc.readNow(USER, PARK)).toMatchObject({ appliedAt: null, error: null });
    expect(s.dataSource.transaction).not.toHaveBeenCalled();
    const old = new Date('2026-12-20T05:00:00Z');
    s.store.set(PARK, { propertyId: PARK, triedAt: old, readAt: old, appliedAt: old, weeklyPct: 12, other: [], error: null });
    expect((await s.svc.readNow(USER, PARK)).appliedAt).not.toBeNull();
    expect(s.profile.upsert).toHaveBeenCalledWith(expect.objectContaining({ weeklyPct: null, monthlyPct: null }), expect.anything());
  });

  it.each([
    ['a failed clear', async (s: ReturnType<typeof setup>) => {
      s.client.get.mockResolvedValue(good([]));
      s.profile.upsert.mockRejectedValueOnce(new Error('db'));
    }],
    ['an unknown rule', async (s: ReturnType<typeof setup>) => {
      s.client.get.mockResolvedValue(good(['new']));
    }],
  ])('filled, then %s, then an empty list → cleared after all', async (_n, middle) => {
    const s = setup({ ZODOMUS_AIRBNB_READ_DISCOUNTS_DRY_RUN: false });
    const again = async () => {
      const row = s.store.get(PARK);
      if (row) s.store.set(PARK, { ...row, triedAt: new Date(0) });
      return s.svc.readNow(USER, PARK);
    };
    const first = await again();
    expect(first.appliedAt).toBe(first.readAt);
    await middle(s);
    const skipped = await again();
    expect(skipped.appliedAt).toBe(first.appliedAt);
    s.client.get.mockResolvedValue(good([]));
    s.profile.upsert.mockClear();
    const last = await again();
    expect(s.profile.upsert).toHaveBeenCalledWith(expect.objectContaining({ weeklyPct: null }), expect.anything());
    expect(last).toMatchObject({ error: null, appliedAt: last.readAt });
  });

  it('filling in fails: recorded with an error, so the timer waits 3 hours', async () => {
    const s = setup({ ZODOMUS_AIRBNB_READ_DISCOUNTS_DRY_RUN: false });
    s.deals.upsert.mockRejectedValue(new Error('no table'));
    expect(await s.svc.readNow(USER, PARK)).toMatchObject({ weeklyPct: 10, appliedAt: null, error: 'Прочитано, но заполнить поля не удалось' });
    await s.svc.tick();
    expect(s.client.get).toHaveBeenCalledTimes(1);
  });

  it('wiring: ZodomusModule exports the client (an @Optional token that is not exported arrives as undefined)', () => {
    expect(Reflect.getMetadata('exports', ZodomusModule)).toContain(ZODOMUS_CLIENT);
    expect(Reflect.getMetadata('imports', AirbnbModule)).toContain(ZodomusModule);
    expect(Reflect.getMetadata('providers', AirbnbModule)).toContain(AirbnbDiscountsService);
  });

  it.each([
    ['Zodomus fails', () => Promise.reject(new Error('502')), 'Airbnb не ответил, попробуем позже'],
    ['no list in the answer', () => Promise.resolve({ response: {} }), 'В ответе Airbnb нет списка скидок'],
    ['empty answer', () => Promise.resolve(undefined), 'В ответе Airbnb нет списка скидок'],
  ])('%s: the last good values stay, nothing is filled in', async (_n, reply, error) => {
    const s = setup({ ZODOMUS_AIRBNB_READ_DISCOUNTS_DRY_RUN: false });
    const old = new Date('2026-12-20T05:00:00Z');
    s.store.set(PARK, { propertyId: PARK, triedAt: old, readAt: old, appliedAt: old, weeklyPct: 12, other: [], error: null });
    s.client.get.mockImplementation(reply);
    const v = await s.svc.readNow(USER, PARK);
    expect(v).toMatchObject({ error, weeklyPct: 12, readAt: old.toISOString(), appliedAt: old.toISOString() });
    expect(v.triedAt).not.toBe(old.toISOString());
    expect(s.dataSource.transaction).not.toHaveBeenCalled();
  });

  it('a good read after a failed one clears the error; removed discounts become empty', async () => {
    const s = setup();
    const old = new Date('2026-12-20T05:00:00Z');
    s.store.set(PARK, { propertyId: PARK, triedAt: old, readAt: old, weeklyPct: 12, monthlyPct: 20, other: ['x'], error: 'e' });
    s.client.get.mockResolvedValue(good([]));
    expect(await s.svc.readNow(USER, PARK)).toMatchObject({ error: null, weeklyPct: null, monthlyPct: null, other: [] });
  });

  it('never reads another listing: not in the pilot, not connected, connected to a foreign listing, not on the flag list', async () => {
    const cases = [
      { s: setup({}, { connected: ['11111111-1111-4111-8111-111111111111'] }), id: '11111111-1111-4111-8111-111111111111' },
      { s: setup({}, { connected: [] }), id: PARK },
      { s: setup({}, { listingId: '999' }), id: PARK },
      { s: setup({ ZODOMUS_AIRBNB_READ_DISCOUNTS_PROPERTY_IDS: AIRBNB_PILOT_PAIRS[0]!.propertyId }), id: PARK },
    ];
    for (const { s, id } of cases) {
      await expect(s.svc.readNow(USER, id)).rejects.toBeInstanceOf(ForbiddenException);
      expect(await s.svc.view(USER, id)).toMatchObject({ enabled: true, available: false, readAt: null });
      await s.svc.tick();
      expect(s.client.get).not.toHaveBeenCalled();
    }
  });

  it("somebody else's property → 404 before any read", async () => {
    const s = setup();
    s.property.findOneForUser.mockRejectedValue(new NotFoundException());
    await expect(s.svc.readNow(USER, PARK)).rejects.toBeInstanceOf(NotFoundException);
    await expect(s.svc.view(USER, PARK)).rejects.toBeInstanceOf(NotFoundException);
    expect(s.client.get).not.toHaveBeenCalled();
  });

  it('pressed twice: one request within a minute, and one shared by simultaneous reads', async () => {
    const s = setup();
    await Promise.all([s.svc.readNow(USER, PARK), s.svc.readNow(USER, PARK), s.svc.tick()]);
    await s.svc.readNow(USER, PARK);
    expect(s.client.get).toHaveBeenCalledTimes(1);
  });

  it('timer: reads the flag list only, then not again until a day passes; a failure is retried after 3 hours', async () => {
    const s = setup({ ZODOMUS_AIRBNB_READ_DISCOUNTS_PROPERTY_IDS: ` ${PARK.toUpperCase()} , ` }, { connected: AIRBNB_PILOT_PAIRS.map((p) => p.propertyId) });
    const t0 = new Date('2026-12-22T05:00:00Z').getTime();
    const at = (error: string | null) => s.store.set(PARK, { propertyId: PARK, triedAt: new Date(t0), readAt: null, other: [], error });
    const H = 3_600_000;
    await s.svc.tick();
    expect(s.client.get.mock.calls).toHaveLength(1);
    for (const [error, ms, calls] of [[null, 24 * H - 1, 0], [null, 24 * H, 1], ['e', 3 * H - 1, 0], ['e', 3 * H, 1]] as const) {
      at(error);
      s.client.get.mockClear();
      await s.svc.tick(new Date(t0 + ms));
      expect(s.client.get).toHaveBeenCalledTimes(calls);
    }
  });

  it('timer: empty list = all five; one property failing in the database does not stop the others', async () => {
    const s = setup({ ZODOMUS_AIRBNB_READ_DISCOUNTS_PROPERTY_IDS: '' }, { connected: AIRBNB_PILOT_PAIRS.map((p) => p.propertyId) });
    s.listings.findOne.mockRejectedValueOnce(new Error('db'));
    await s.svc.tick();
    expect(s.client.get).toHaveBeenCalledTimes(4);
  });

  it('columns of 1779400000000 missing: the button names that SQL', async () => {
    const s = setup();
    s.reads.findOne.mockRejectedValue(new QueryFailedError('q', [], Object.assign(new Error('no column'), { code: '42703' }) as never));
    await expect(s.svc.readNow(USER, PARK)).rejects.toThrow('1779400000000');
  });

  it('migration not run: the button says so, the timer stops quietly', async () => {
    const s = setup();
    const missing = new QueryFailedError('q', [], Object.assign(new Error('no table'), { code: '42P01' }) as never);
    s.reads.findOne.mockRejectedValue(missing);
    await expect(s.svc.readNow(USER, PARK)).rejects.toThrow('1779300000000');
    await expect(s.svc.view(USER, PARK)).rejects.toThrow('1779300000000');
    await expect(s.svc.tick()).resolves.toBeUndefined();
    expect(s.client.get).not.toHaveBeenCalled();
  });
});
