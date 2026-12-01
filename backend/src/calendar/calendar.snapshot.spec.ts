/**
 * Calendar + stored Booking snapshot: properties the snapshot covers are read from the database (no Zodomus
 * call while the person waits); the rest are read live, exactly as before; snapshot off = as before.
 */
import type { Repository } from 'typeorm';
import { CalendarService } from './calendar.service';
import type { BookingEntity } from '../booking/entities/booking.entity';
import type { PropertyService } from '../property/property.service';
import type { ZodomusSyncService } from '../integrations/zodomus/zodomus-sync.service';
import type { AriSnapshotService, StoredOverlay } from '../integrations/zodomus/ari-snapshot/ari-snapshot.service';
import type { PropertyEntity } from '../property/entities/property.entity';

function emptyOverlay(extra: Record<string, unknown> = {}) {
  return {
    blockedDays: [],
    restrictions: [],
    nightlyPrices: {},
    nightlyPricesFrom: {},
    nightlyPricesFromOpen: {},
    nightlyPriceMeta: {},
    otaCurrency: 'PLN',
    ariUnavailable: false,
    ...extra,
  };
}

function setup(opts: { snapshotFor?: string[]; withSnapshot?: boolean; readFails?: boolean } = {}) {
  const properties = ['stored', 'live', 'plain'].map(
    (id) => ({ id, name: id, currency: 'PLN', timezone: 'Europe/Warsaw', channelListings: [] }) as unknown as PropertyEntity,
  );
  const qb: Record<string, jest.Mock> = {};
  for (const m of ['where', 'andWhere', 'orderBy']) qb[m] = jest.fn(() => qb);
  qb.getMany = jest.fn(async () => []);
  const bookingRepo = { createQueryBuilder: jest.fn(() => qb) } as unknown as Repository<BookingEntity>;
  const propertyService = { findAllByOwner: jest.fn(async () => properties) } as unknown as PropertyService;
  const getInventoryOverlayForProperty = jest.fn(async () => emptyOverlay({ nightlyPrices: { '2026-12-01': 111 } }));
  const sync = {
    isPropertyZodomusLinked: (p: PropertyEntity) => p.id !== 'plain',
    getInventoryOverlayForProperty,
  } as unknown as ZodomusSyncService;
  const snapshotFor = new Set(opts.snapshotFor ?? ['stored']);
  const readOverlays = jest.fn(async (props: PropertyEntity[]) => {
    if (opts.readFails) throw new Error('db down');
    return new Map<string, StoredOverlay>(
      props.map((p) => [
        p.id,
        {
          overlay: emptyOverlay({ nightlyPrices: { '2026-12-01': 222 }, blockedDays: ['2026-12-02'] }),
          fetchedAt: '2026-12-01T09:00:00.000Z',
          pending: false,
          refreshing: true,
          stale: true,
        },
      ]),
    );
  });
  const snapshot = {
    enabledFor: (p: PropertyEntity) => snapshotFor.has(p.id),
    covers: (_p: PropertyEntity, to: string) => to <= '2027-12-02',
    readOverlays,
  } as unknown as AriSnapshotService;
  const svc = new CalendarService(bookingRepo, propertyService, sync, opts.withSnapshot === false ? undefined : snapshot);
  return { svc, getInventoryOverlayForProperty, readOverlays };
}

describe('CalendarService.getCalendarData with the Booking snapshot', () => {
  it('covered properties come from the database, the others live; read time and «pending» are passed on', async () => {
    const t = setup();
    const res = await t.svc.getCalendarData('u', '2026-12-01', '2026-12-14');
    expect(t.readOverlays).toHaveBeenCalledTimes(1);
    expect((t.readOverlays.mock.calls[0] as unknown[])[1]).toBe('2026-12-01');
    expect((t.readOverlays.mock.calls[0] as unknown[])[2]).toBe('2026-12-15'); // last visible night included
    expect(t.getInventoryOverlayForProperty.mock.calls.map((c) => (c as unknown[])[0] as PropertyEntity).map((p) => p.id)).toEqual([
      'live',
    ]);
    const byId = new Map(res.properties.map((p) => [p.uuid, p]));
    expect(byId.get('stored')).toMatchObject({
      otaNightlyPrices: { '2026-12-01': 222 },
      otaBlockedDays: ['2026-12-02'],
      otaAriFetchedAt: '2026-12-01T09:00:00.000Z',
      otaAriPending: false,
      otaAriRefreshing: true,
      otaAriStale: true,
    });
    expect(byId.get('live')).toMatchObject({ otaNightlyPrices: { '2026-12-01': 111 } });
    expect(byId.get('live')!.otaAriFetchedAt).toBeUndefined();
    expect(byId.get('live')!.otaAriRefreshing).toBeUndefined();
    expect(byId.get('plain')!.otaNightlyPrices).toBeUndefined();
  });

  it('snapshot off for everything → reads live as before, the database is not asked', async () => {
    const t = setup({ snapshotFor: [] });
    await t.svc.getCalendarData('u', '2026-12-01', '2026-12-14');
    expect(t.readOverlays).not.toHaveBeenCalled();
    expect(t.getInventoryOverlayForProperty).toHaveBeenCalledTimes(2);
  });

  it('no snapshot service at all (module not wired) → as before', async () => {
    const t = setup({ withSnapshot: false });
    await t.svc.getCalendarData('u', '2026-12-01', '2026-12-14');
    expect(t.getInventoryOverlayForProperty).toHaveBeenCalledTimes(2);
  });

  it('the snapshot read fails → those properties fall back to the live read, the calendar still answers', async () => {
    const t = setup({ readFails: true });
    const res = await t.svc.getCalendarData('u', '2026-12-01', '2026-12-14');
    expect(t.getInventoryOverlayForProperty).toHaveBeenCalledTimes(2);
    expect(res.properties).toHaveLength(3);
  });

  it('dates past the stored year are read live, as before', async () => {
    const t = setup();
    await t.svc.getCalendarData('u', '2027-12-20', '2027-12-31');
    expect(t.readOverlays).not.toHaveBeenCalled();
    expect(t.getInventoryOverlayForProperty).toHaveBeenCalledTimes(2);
  });

  it('the month view of one property reads only that property', async () => {
    const t = setup();
    await t.svc.getCalendarData('u', '2026-12-01', '2026-12-31', 'stored');
    expect((t.readOverlays.mock.calls[0] as unknown[])[0]).toEqual([expect.objectContaining({ id: 'stored' })]);
    expect(t.getInventoryOverlayForProperty).not.toHaveBeenCalled();
  });
});
