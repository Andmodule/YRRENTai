import { BadRequestException, ConflictException } from '@nestjs/common';
import { BOOKING_STATUS } from '@rentai/shared';
import { BookingService } from './booking.service';
import type { BookingEntity } from './entities/booking.entity';

describe('BookingService.transition OTA cancel guard', () => {
  function buildService(
    booking: BookingEntity,
    linked = true,
    opts: { noShowResell?: boolean; overlap?: Partial<BookingEntity> | null } = {},
  ) {
    const overlapQb = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue(opts.overlap ?? null),
    };
    const bookingRepository = {
      findOne: jest.fn().mockResolvedValue(booking),
      save: jest.fn(async (b: BookingEntity) => b),
      createQueryBuilder: jest.fn(() => overlapQb),
    };
    const propertyService = {
      findOneForUser: jest.fn().mockResolvedValue({
        id: booking.propertyId,
        timezone: 'UTC',
        zodomusPropertyId: linked ? '10322630' : null,
        channelListings: [],
      }),
    };
    const zodomusAvailabilityPush = {
      scheduleAvailabilityPush: jest.fn(),
      pushAvailabilityNow: jest.fn().mockResolvedValue({
        pushed: true,
        segmentCount: 1,
        segmentsDispatched: 1,
        targetCount: 1,
        nightsEvaluated: 2,
        dispatchMode: 'inline',
      }),
    };
    const zodomusSync = {
      pullLiveOtaBookingsForDirectBooking: jest.fn(),
      isPropertyZodomusLinked: jest.fn().mockReturnValue(linked),
    };
    const calendarGateway = {
      emitCalendarChanged: jest.fn(),
    };
    const eventEmitter = { emit: jest.fn() };
    const guestService = {};

    const service = new BookingService(
      bookingRepository as never,
      eventEmitter as never,
      propertyService as never,
      zodomusAvailabilityPush as never,
      zodomusSync as never,
      calendarGateway as never,
      guestService as never,
      { get: (k: string) => (k === 'BOOKING_NO_SHOW_RESELL_ENABLED' ? Boolean(opts.noShowResell) : undefined) } as never,
    );
    return { service, bookingRepository, zodomusAvailabilityPush, calendarGateway, overlapQb };
  }

  it('rejects cancelling an OTA booking from CRM', async () => {
    const booking = {
      id: 'b1',
      propertyId: 'p1',
      status: BOOKING_STATUS.CONFIRMED,
      zodomusReservationId: 'OTA-99',
      checkIn: new Date('2026-09-01T12:00:00.000Z'),
      checkOut: new Date('2026-09-03T12:00:00.000Z'),
      overbookingConflict: false,
      overbookingConflictWithBookingId: null,
      overbookingDetectedAt: null,
    } as BookingEntity;

    const { service, zodomusAvailabilityPush } = buildService(booking);

    await expect(
      service.transition('b1', BOOKING_STATUS.CANCELLED, 'u1', 'manager', 'OWNER'),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(zodomusAvailabilityPush.pushAvailabilityNow).not.toHaveBeenCalled();
    expect(zodomusAvailabilityPush.scheduleAvailabilityPush).not.toHaveBeenCalled();
  });

  it('cancels direct booking and awaits availability push to reopen nights', async () => {
    const booking = {
      id: 'b2',
      propertyId: 'p1',
      status: BOOKING_STATUS.CONFIRMED,
      zodomusReservationId: null,
      checkIn: new Date('2026-09-01T12:00:00.000Z'),
      checkOut: new Date('2026-09-03T12:00:00.000Z'),
      overbookingConflict: true,
      overbookingConflictWithBookingId: 'other',
      overbookingDetectedAt: new Date(),
    } as BookingEntity;

    const { service, bookingRepository, zodomusAvailabilityPush, calendarGateway } =
      buildService(booking);

    const saved = await service.transition(
      'b2',
      BOOKING_STATUS.CANCELLED,
      'u1',
      'manager',
      'OWNER',
    );

    expect(saved.status).toBe(BOOKING_STATUS.CANCELLED);
    expect(saved.overbookingConflict).toBe(false);
    expect(saved.overbookingConflictWithBookingId).toBeNull();
    expect(zodomusAvailabilityPush.pushAvailabilityNow).toHaveBeenCalledWith(
      'p1',
      expect.objectContaining({
        dateFromISO: expect.any(String),
        dateToISO: expect.any(String),
        awaitUpstream: true,
        ignoreAutoPushDisable: true,
      }),
    );
    expect(zodomusAvailabilityPush.scheduleAvailabilityPush).not.toHaveBeenCalled();
    expect(calendarGateway.emitCalendarChanged).toHaveBeenCalled();
    expect(bookingRepository.save).toHaveBeenCalled();
  });

  describe('«Гость не приехал» (BOOKING_NO_SHOW_RESELL_ENABLED)', () => {
    const DAY = 24 * 60 * 60 * 1000;
    const noonUtc = (offsetDays: number) => {
      const d = new Date(Date.now() + offsetDays * DAY);
      return new Date(`${d.toISOString().slice(0, 10)}T12:00:00.000Z`);
    };
    const otaBooking = (status: string, ciDays: number, coDays: number) =>
      ({
        id: 'ns1',
        propertyId: 'p1',
        guestName: 'Guest',
        status,
        zodomusReservationId: 'OTA-1',
        checkIn: noonUtc(ciDays),
        checkOut: noonUtc(coDays),
        overbookingConflict: true,
        overbookingConflictWithBookingId: 'x',
        overbookingDetectedAt: new Date(),
      }) as BookingEntity;

    it('marks an OTA booking whose stay started and sends the rooms to Booking right away', async () => {
      const { service, zodomusAvailabilityPush } = buildService(otaBooking(BOOKING_STATUS.CONFIRMED, 0, 2), true, {
        noShowResell: true,
      });
      const saved = await service.transition('ns1', BOOKING_STATUS.NO_SHOW, 'u1', undefined, 'MANAGER');
      expect(saved.status).toBe(BOOKING_STATUS.NO_SHOW);
      expect(saved.overbookingConflict).toBe(false);
      expect(zodomusAvailabilityPush.pushAvailabilityNow).toHaveBeenCalledWith(
        'p1',
        expect.objectContaining({ awaitUpstream: true, ignoreAutoPushDisable: true }),
      );
      expect(zodomusAvailabilityPush.scheduleAvailabilityPush).not.toHaveBeenCalled();
    });

    it('refuses before the check-in day', async () => {
      const { service, bookingRepository } = buildService(otaBooking(BOOKING_STATUS.CONFIRMED, 1, 3), true, {
        noShowResell: true,
      });
      await expect(
        service.transition('ns1', BOOKING_STATUS.NO_SHOW, 'u1', undefined, 'MANAGER'),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(bookingRepository.save).not.toHaveBeenCalled();
    });

    it('refuses when no night is left (check-out today)', async () => {
      const { service } = buildService(otaBooking(BOOKING_STATUS.CONFIRMED, -2, 0), true, { noShowResell: true });
      await expect(
        service.transition('ns1', BOOKING_STATUS.NO_SHOW, 'u1', undefined, 'MANAGER'),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('flag off: taking a no-show back stays an invalid transition', async () => {
      const { service } = buildService(otaBooking(BOOKING_STATUS.NO_SHOW, 0, 2));
      await expect(
        service.transition('ns1', BOOKING_STATUS.CONFIRMED, 'u1', undefined, 'MANAGER'),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('takes a no-show back while its nights are not resold', async () => {
      const { service, zodomusAvailabilityPush } = buildService(otaBooking(BOOKING_STATUS.NO_SHOW, -1, 2), true, {
        noShowResell: true,
      });
      const saved = await service.transition('ns1', BOOKING_STATUS.CONFIRMED, 'u1', undefined, 'MANAGER');
      expect(saved.status).toBe(BOOKING_STATUS.CONFIRMED);
      expect(zodomusAvailabilityPush.pushAvailabilityNow).toHaveBeenCalled();
    });

    it('refuses to take it back when a night was resold', async () => {
      const { service, bookingRepository } = buildService(otaBooking(BOOKING_STATUS.NO_SHOW, -1, 2), true, {
        noShowResell: true,
        overlap: { guestName: 'New guest', checkIn: noonUtc(0), checkOut: noonUtc(1) },
      });
      await expect(
        service.transition('ns1', BOOKING_STATUS.CONFIRMED, 'u1', undefined, 'MANAGER'),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(bookingRepository.save).not.toHaveBeenCalled();
    });
  });
});
