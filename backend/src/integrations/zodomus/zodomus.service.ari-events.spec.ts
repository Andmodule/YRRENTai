/**
 * Every successful write to a channel tells the Booking snapshot to re-read that property
 * (ZODOMUS_ARI_WRITTEN). A failed write tells nothing; reads tell nothing; no emitter = no change.
 */
import type { EventEmitter2 } from '@nestjs/event-emitter';
import { ZodomusService } from './zodomus.service';
import type { ZodomusClient } from './zodomus.client';
import { ZODOMUS_ARI_WRITTEN } from './zodomus-ari-events';

function service(post = jest.fn().mockResolvedValue({ ok: 1 })) {
  const get = jest.fn().mockResolvedValue({});
  const emit = jest.fn();
  const svc = new ZodomusService({ post, get } as unknown as ZodomusClient, { emit } as unknown as EventEmitter2);
  return { svc, post, get, emit };
}

describe('ZodomusService — ZODOMUS_ARI_WRITTEN', () => {
  it('setRates: channel, property, last night (exclusive end); the response is still returned', async () => {
    const { svc, emit } = service();
    const res = await svc.setRates({
      channelId: 1,
      propertyId: ' 11021398 ',
      roomId: 'r',
      rateId: 't',
      dateFrom: '2026-12-01',
      dateToExclusive: '2026-12-05',
      currencyCode: 'PLN',
      price: 500,
    });
    expect(res).toEqual({ ok: 1 });
    expect(emit).toHaveBeenCalledWith(ZODOMUS_ARI_WRITTEN, {
      channelId: 1,
      externalPropertyId: '11021398',
      lastNight: '2026-12-05',
    });
  });

  it('setAvailability and setAvailabilityMultiple (latest end of all segments)', async () => {
    const { svc, emit } = service();
    await svc.setAvailability(1, 'P', 'R', '2026-12-01', '2026-12-03', 1);
    await svc.setAvailabilityMultiple(1, 'P', [
      { roomId: 'R', dateFrom: '2026-12-01', dateTo: '2027-04-01', availability: 1 },
      { roomId: 'R', dateFrom: '2026-12-01', dateTo: '2026-12-10', availability: 0 },
    ]);
    expect(emit.mock.calls.map((c) => c[1].lastNight)).toEqual(['2026-12-03', '2027-04-01']);
  });

  it('setAvailabilityMultiple with no segments sends and tells nothing', async () => {
    const { svc, post, emit } = service();
    await svc.setAvailabilityMultiple(1, 'P', []);
    expect(post).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it('promotions: create, activate, deactivate', async () => {
    const { svc, emit } = service();
    await svc.createPromotion({ channelId: 1, propertyId: 'P', name: 'x' });
    await svc.activatePromotion(1, 'P', '9');
    await svc.deactivatePromotion(1, 'P', '9');
    expect(emit).toHaveBeenCalledTimes(3);
    for (const c of emit.mock.calls) expect(c[1]).toMatchObject({ channelId: 1, externalPropertyId: 'P' });
  });

  it('a failed write tells nothing and still throws', async () => {
    const { svc, emit } = service(jest.fn().mockRejectedValue(new Error('HTTP 400')));
    await expect(svc.setAvailability(1, 'P', 'R', '2026-12-01', '2026-12-03', 1)).rejects.toThrow('HTTP 400');
    expect(emit).not.toHaveBeenCalled();
  });

  it('reads tell nothing', async () => {
    const { svc, emit } = service();
    await svc.getAvailability(1, 'P', '2026-12-01', '2026-12-02');
    expect(emit).not.toHaveBeenCalled();
  });

  it('a listener error never breaks the write; no emitter is fine', async () => {
    const { svc, emit } = service();
    emit.mockImplementation(() => {
      throw new Error('listener');
    });
    await expect(svc.setAvailability(1, 'P', 'R', '2026-12-01', '2026-12-03', 1)).resolves.toBeUndefined();
    const bare = new ZodomusService({ post: jest.fn().mockResolvedValue({}) } as unknown as ZodomusClient);
    await expect(bare.setAvailability(1, 'P', 'R', '2026-12-01', '2026-12-03', 1)).resolves.toBeUndefined();
  });
});
