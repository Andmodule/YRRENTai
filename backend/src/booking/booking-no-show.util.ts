import { BOOKING_STATUS } from '@rentai/shared';
import { formatInTimeZone } from 'date-fns-tz';

/**
 * «Гость не приехал» (BOOKING_NO_SHOW_RESELL_ENABLED): a confirmed booking whose guest did not arrive is marked
 * NO_SHOW; its nights from today on stop blocking, so Booking gets a room to sell again while the booking stays
 * active there (the manager resells the night, as in the extranet: «Номера на продажу» 1 over an active booking).
 * The booking keeps its dates and money in RentAI.
 */
export function isNoShowResellEnabled(config: { get: (key: string) => unknown }): boolean {
  const v = config.get('BOOKING_NO_SHOW_RESELL_ENABLED');
  return v === true || v === 'true' || v === '1' || v === 'yes';
}

type StayLike = { status: string; checkIn: Date; checkOut: Date };

function stayDays(b: StayLike, zone: string): { ci: string; co: string } {
  return {
    ci: formatInTimeZone(b.checkIn, zone, 'yyyy-MM-dd'),
    co: formatInTimeZone(b.checkOut, zone, 'yyyy-MM-dd'),
  };
}

/** A confirmed stay that has started (check-in day is today or past) and still has a night ahead. */
export function canMarkNoShow(b: StayLike, tz: string, now: Date = new Date()): boolean {
  if (b.status !== BOOKING_STATUS.CONFIRMED) return false;
  const zone = tz?.trim() || 'UTC';
  const today = formatInTimeZone(now, zone, 'yyyy-MM-dd');
  const { ci, co } = stayDays(b, zone);
  return ci <= today && today < co;
}

/** A no-show whose stay still has a night ahead can be taken back («Гость всё-таки приехал»). */
export function canUndoNoShow(b: StayLike, tz: string, now: Date = new Date()): boolean {
  if (b.status !== BOOKING_STATUS.NO_SHOW) return false;
  const zone = tz?.trim() || 'UTC';
  const today = formatInTimeZone(now, zone, 'yyyy-MM-dd');
  const { co } = stayDays(b, zone);
  return today < co;
}

/** Nights of a booking, `yyyy-MM-dd` in the property timezone, check-out excluded. */
export function bookingNightKeys(b: Pick<StayLike, 'checkIn' | 'checkOut'>, tz: string): string[] {
  const zone = tz?.trim() || 'UTC';
  const ci = formatInTimeZone(b.checkIn, zone, 'yyyy-MM-dd');
  const co = formatInTimeZone(b.checkOut, zone, 'yyyy-MM-dd');
  const out: string[] = [];
  let cur = ci;
  while (cur < co && out.length < 800) {
    out.push(cur);
    const d = new Date(`${cur}T12:00:00.000Z`);
    d.setUTCDate(d.getUTCDate() + 1);
    cur = d.toISOString().slice(0, 10);
  }
  return out;
}

/**
 * An inbound OTA / iCal update must not wake a no-show: the channel still reports the booking as confirmed
 * (Booking keeps it active), but the manager has freed its nights. Cancellation from the channel still wins.
 */
export function keepNoShowOnInbound(previousStatus: string | null | undefined, inboundStatus: string): string {
  if (previousStatus !== BOOKING_STATUS.NO_SHOW) return inboundStatus;
  if (inboundStatus === BOOKING_STATUS.CANCELLED || inboundStatus === BOOKING_STATUS.DECLINED) return inboundStatus;
  return BOOKING_STATUS.NO_SHOW;
}
