import { BOOKING_STATUS } from '@rentai/shared';
import {
  bookingNightKeys,
  canMarkNoShow,
  canUndoNoShow,
  isNoShowResellEnabled,
  keepNoShowOnInbound,
} from './booking-no-show.util';

const TZ = 'Europe/Warsaw';
/** 2026-12-14 15:00 Warsaw. */
const NOW = new Date('2026-12-14T14:00:00.000Z');
/** Noon of a Warsaw calendar day, as bookings are stored. */
const day = (ymd: string) => new Date(`${ymd}T11:00:00.000Z`);

const stay = (status: string, ci: string, co: string) => ({ status, checkIn: day(ci), checkOut: day(co) });

describe('booking-no-show.util', () => {
  describe('isNoShowResellEnabled', () => {
    it.each([
      [true, true],
      ['true', true],
      ['1', true],
      ['yes', true],
      [false, false],
      ['false', false],
      [undefined, false],
    ])('%p → %p', (v, expected) => {
      expect(isNoShowResellEnabled({ get: () => v })).toBe(expected);
    });
  });

  describe('canMarkNoShow', () => {
    it('check-in today, nights ahead: yes', () => {
      expect(canMarkNoShow(stay(BOOKING_STATUS.CONFIRMED, '2026-12-14', '2026-12-16'), TZ, NOW)).toBe(true);
    });
    it('check-in yesterday, last night today: yes', () => {
      expect(canMarkNoShow(stay(BOOKING_STATUS.CONFIRMED, '2026-12-13', '2026-12-15'), TZ, NOW)).toBe(true);
    });
    it('check-in tomorrow: no (the guest may still come)', () => {
      expect(canMarkNoShow(stay(BOOKING_STATUS.CONFIRMED, '2026-12-15', '2026-12-17'), TZ, NOW)).toBe(false);
    });
    it('check-out today: no night left to sell', () => {
      expect(canMarkNoShow(stay(BOOKING_STATUS.CONFIRMED, '2026-12-12', '2026-12-14'), TZ, NOW)).toBe(false);
    });
    it.each([BOOKING_STATUS.PENDING, BOOKING_STATUS.CHECKED_IN, BOOKING_STATUS.CANCELLED, BOOKING_STATUS.NO_SHOW])(
      'status %s: no',
      (status) => {
        expect(canMarkNoShow(stay(status, '2026-12-14', '2026-12-16'), TZ, NOW)).toBe(false);
      },
    );
    it('uses the property day, not UTC: 00:30 Warsaw on the 15th is already the 15th', () => {
      const lateNight = new Date('2026-12-14T23:30:00.000Z');
      expect(canMarkNoShow(stay(BOOKING_STATUS.CONFIRMED, '2026-12-15', '2026-12-16'), TZ, lateNight)).toBe(true);
      expect(canMarkNoShow(stay(BOOKING_STATUS.CONFIRMED, '2026-12-15', '2026-12-16'), 'UTC', lateNight)).toBe(false);
    });
  });

  describe('canUndoNoShow', () => {
    it('no-show with a night ahead: yes', () => {
      expect(canUndoNoShow(stay(BOOKING_STATUS.NO_SHOW, '2026-12-14', '2026-12-15'), TZ, NOW)).toBe(true);
    });
    it('no-show whose stay ended: no', () => {
      expect(canUndoNoShow(stay(BOOKING_STATUS.NO_SHOW, '2026-12-12', '2026-12-14'), TZ, NOW)).toBe(false);
    });
    it('not a no-show: no', () => {
      expect(canUndoNoShow(stay(BOOKING_STATUS.CONFIRMED, '2026-12-14', '2026-12-15'), TZ, NOW)).toBe(false);
    });
  });

  describe('bookingNightKeys', () => {
    it('lists the nights, check-out excluded', () => {
      expect(bookingNightKeys({ checkIn: day('2026-12-30'), checkOut: day('2027-01-02') }, TZ)).toEqual([
        '2026-12-30',
        '2026-12-31',
        '2027-01-01',
      ]);
    });
    it('same day in and out: no nights', () => {
      expect(bookingNightKeys({ checkIn: day('2026-12-14'), checkOut: day('2026-12-14') }, TZ)).toEqual([]);
    });
  });

  describe('keepNoShowOnInbound', () => {
    it('a channel update keeps the no-show', () => {
      expect(keepNoShowOnInbound(BOOKING_STATUS.NO_SHOW, BOOKING_STATUS.CONFIRMED)).toBe(BOOKING_STATUS.NO_SHOW);
      expect(keepNoShowOnInbound(BOOKING_STATUS.NO_SHOW, BOOKING_STATUS.PENDING)).toBe(BOOKING_STATUS.NO_SHOW);
    });
    it('a cancellation from the channel wins', () => {
      expect(keepNoShowOnInbound(BOOKING_STATUS.NO_SHOW, BOOKING_STATUS.CANCELLED)).toBe(BOOKING_STATUS.CANCELLED);
      expect(keepNoShowOnInbound(BOOKING_STATUS.NO_SHOW, BOOKING_STATUS.DECLINED)).toBe(BOOKING_STATUS.DECLINED);
    });
    it('other bookings take the channel status', () => {
      expect(keepNoShowOnInbound(BOOKING_STATUS.CONFIRMED, BOOKING_STATUS.CANCELLED)).toBe(BOOKING_STATUS.CANCELLED);
      expect(keepNoShowOnInbound(null, BOOKING_STATUS.CONFIRMED)).toBe(BOOKING_STATUS.CONFIRMED);
    });
  });
});
