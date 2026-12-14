import { Injectable, Logger, Inject, Optional, forwardRef } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import { Brackets, Repository } from 'typeorm';
import { addDays, format, parseISO } from 'date-fns';
import { BookingEntity } from '../booking/entities/booking.entity';
import { formatCalendarDayInTimezone } from '../booking/booking-availability.util';
import { liveOverbookingIds } from './calendar-overbooking.util';
import { bookingNightKeys, canMarkNoShow, canUndoNoShow, isNoShowResellEnabled } from '../booking/booking-no-show.util';
import { PropertyService } from '../property/property.service';
import { ZodomusSyncService } from '../integrations/zodomus/zodomus-sync.service';
import { AriSnapshotService } from '../integrations/zodomus/ari-snapshot/ari-snapshot.service';
import { resolveOtaChannelCurrency } from '../integrations/zodomus/zodomus-reservation-price.util';
import { BOOKING_STATUSES_BLOCKING_AVAILABILITY, type BookingStatus as SharedBookingStatus } from '@rentai/shared';
import type {
  OtaCalendarRestrictionHint,
  OtaNightlyPriceMeta,
} from '../integrations/zodomus/zodomus-inventory.util';
import { sumNightlyPriceMap } from '../integrations/zodomus/zodomus-inventory.util';
import type { PropertyEntity } from '../property/entities/property.entity';

export interface CalendarPropertyDto {
  uuid: string;
  title: string;
  avatarUrl?: string;
  /** CRM property currency (ISO 4217). */
  currency: string;
  /** Есть внешний id Zodomus — доступна синхронизация OTA. */
  zodomusLinked: boolean;
  /** Для UI-бейджа; дублирует флаг выше. */
  zodomusPropertyId?: string | null;
  /** Persisted Zodomus channel status (null = unknown / not checked). */
  zodomusStatus?: string | null;
  zodomusStatusDetail?: string | null;
  /**
   * Nights closed on the channel (GET /availability: avail=0, booked>0, or closed)
   * that are not already covered by a local booking bar.
   */
  otaBlockedDays?: string[];
  /** Rate restriction hints (min stay, closed) for tooltip / UI. */
  otaRestrictions?: OtaCalendarRestrictionHint[];
  /**
   * Nightly Standard (or preferred) rack from Zodomus GET /availability (major units).
   * Not Booking.com Genius / public B2C price.
   */
  otaNightlyPrices?: Record<string, number>;
  /**
   * Cheapest open non-child rate excluding Weekly/Monthly/LOS (major units).
   * Approximate Booking "from" rack without Genius.
   */
  otaNightlyPricesFrom?: Record<string, number>;
  /** Cheapest rate that is open for sale that night — what a guest can book (no closed rates). */
  otaNightlyPricesFromOpen?: Record<string, number>;
  /** Which rate won for `otaNightlyPrices` per night. */
  otaNightlyPriceMeta?: Record<string, OtaNightlyPriceMeta>;
  /** Channel currency for rack display / push-rates (ARI when present, else resolved). */
  otaCurrency?: string | null;
  /** Live ARI fetch failed for all linked channels. */
  ariUnavailable?: boolean;
  /**
   * Stored Booking snapshot (ZODOMUS_ARI_SNAPSHOT_ENABLED): when the oldest night shown was read from Booking
   * (ISO). Absent when the calendar read Zodomus live.
   */
  otaAriFetchedAt?: string | null;
  /** Stored snapshot: some nights of the window are not read from Booking yet. */
  otaAriPending?: boolean;
  /** Stored snapshot: RentAI just wrote to Booking; the re-read is still to come (~half a minute). */
  otaAriRefreshing?: boolean;
  /** Stored snapshot: the nights shown are late for their normal refresh (Booking / Zodomus keeps failing). */
  otaAriStale?: boolean;
}

export type CalendarBookingStatus = 'confirmed' | 'pending' | 'cleaning' | 'blocked' | 'cancelled';
export type CalendarBookingChannel = 'booking' | 'airbnb' | 'direct' | 'other';

export interface CalendarReservationDto {
  uuid: string;
  /** Внутренний id брони или внешний id Zodomus для отображения. */
  externalId: string;
  /** Подтянута из channel manager (Zodomus). */
  fromOta: boolean;
  propertyId: string;
  guestName: string;
  guestEmail: string | null;
  guestPhone: string | null;
  guestsCount: number | null;
  guestsAdults: number | null;
  guestsChildren: number | null;
  notes: string | null;
  internalNotes: string | null;
  paymentStatus: 'unpaid' | 'partial' | 'paid';
  /** Payment / payout hint from OTA (Zodomus) when channel sends it. */
  otaPaymentHint: string | null;
  /** Manual direct booking only; null for OTA. */
  directSource: string | null;
  channel: CalendarBookingChannel;
  status: CalendarBookingStatus;
  totalPrice: number;
  currency: string;
  checkIn: string;
  checkOut: string;
  chatThreadId: string | null;
  /** Inbound OTA booking overlaps another blocking booking on the property. */
  overbookingConflict: boolean;
  overbookingConflictWithBookingId: string | null;
  /** «Гость не приехал» was marked (status NO_SHOW; shown as cancelled). */
  noShow: boolean;
  /** What the booking card may offer (BOOKING_NO_SHOW_RESELL_ENABLED): mark, take back, or nothing. */
  noShowAction: 'mark' | 'undo' | null;
}

@Injectable()
export class CalendarService {
  private readonly logger = new Logger(CalendarService.name);

  constructor(
    @InjectRepository(BookingEntity)
    private readonly bookingRepository: Repository<BookingEntity>,
    private readonly propertyService: PropertyService,
    @Inject(forwardRef(() => ZodomusSyncService))
    private readonly zodomusSync: ZodomusSyncService,
    @Optional()
    @Inject(forwardRef(() => AriSnapshotService))
    private readonly ariSnapshot?: AriSnapshotService,
    @Optional()
    private readonly config?: ConfigService,
  ) {}

  /** «Гость не приехал» (BOOKING_NO_SHOW_RESELL_ENABLED). */
  private get noShowResell(): boolean {
    return this.config ? isNoShowResellEnabled(this.config) : false;
  }

  async getCalendarData(
    userId: string,
    from: string,
    to: string,
    /** Only this property of the owner (none when it is not theirs). */
    onlyPropertyId?: string,
  ): Promise<{ properties: CalendarPropertyDto[]; reservations: CalendarReservationDto[] }> {
    const owned = await this.propertyService.findAllByOwner(userId);
    const properties = onlyPropertyId ? owned.filter((p) => p.id === onlyPropertyId) : owned;
    if (properties.length === 0) {
      return { properties: [], reservations: [] };
    }

    const fromYmd = from.trim();
    const toYmd = to.trim();
    /** Zodomus GET /availability treats dateTo as exclusive — include the last visible day. */
    const availabilityDateToExclusive = format(
      addDays(parseISO(`${toYmd}T12:00:00.000Z`), 1),
      'yyyy-MM-dd',
    );

    const linked = properties.filter((p) => this.zodomusSync.isPropertyZodomusLinked(p));

    /**
     * Do NOT pull reservations-summary or queue on the calendar request path.
     * Summary is onboarding-only; live updates come from webhooks + cron queue poll.
     * Calendar only needs GET /availability overlay (rate-limited + cached in sync service).
     */

    const propertyIds = properties.map((p) => p.id);
    const tzByPropertyId = new Map(properties.map((p) => [p.id, p.timezone || 'UTC']));
    /**
     * Parse from/to as UTC calendar midnights and widen by ±14h so bookings stored as
     * noon-in-property-TZ still overlap the requested window regardless of process TZ.
     */
    const rangeStart = new Date(parseISO(`${fromYmd}T00:00:00.000Z`).getTime() - 14 * 60 * 60 * 1000);
    const rangeEndExclusive = new Date(
      addDays(parseISO(`${toYmd}T00:00:00.000Z`), 1).getTime() + 14 * 60 * 60 * 1000,
    );

    const bookings = await this.bookingRepository
      .createQueryBuilder('b')
      .where('b.propertyId IN (:...propertyIds)', { propertyIds })
      .andWhere('b.checkIn < :rangeEndExclusive', { rangeEndExclusive })
      .andWhere('b.checkOut > :rangeStart', { rangeStart })
      .orderBy('b.checkIn', 'ASC')
      .getMany();

    // The overbooking flag is set once, when the channel booking comes in: show it only while a clash is still there.
    const stillOverbooked = liveOverbookingIds(bookings);
    // A stay running past the window may clash with one outside it: those few are asked of the database.
    const edge = bookings.filter(
      (b) =>
        b.overbookingConflict &&
        !stillOverbooked.has(b.id) &&
        BOOKING_STATUSES_BLOCKING_AVAILABILITY.includes(b.status as SharedBookingStatus) &&
        (b.checkIn.getTime() < rangeStart.getTime() || b.checkOut.getTime() > rangeEndExclusive.getTime()),
    );
    const edgeClash = await Promise.all(
      edge.map((b) =>
        this.bookingRepository
          .createQueryBuilder('o')
          .where('o.propertyId = :propertyId', { propertyId: b.propertyId })
          .andWhere('o.id != :id', { id: b.id })
          .andWhere('o.status IN (:...blocking)', { blocking: [...BOOKING_STATUSES_BLOCKING_AVAILABILITY] })
          .andWhere('o.checkIn < :checkOut', { checkOut: b.checkOut })
          .andWhere('o.checkOut > :checkIn', { checkIn: b.checkIn })
          .getCount(),
      ),
    );
    edge.forEach((b, i) => {
      if (edgeClash[i]! > 0) stillOverbooked.add(b.id);
    });
    const reservations: CalendarReservationDto[] = bookings.map((b) => {
      const prop = properties.find((p) => p.id === b.propertyId);
      const dto = mapBookingToCalendarDto(
        b,
        tzByPropertyId.get(b.propertyId) ?? 'UTC',
        prop,
        this.noShowResell,
      );
      if (dto.overbookingConflict && !stillOverbooked.has(b.id)) {
        dto.overbookingConflict = false;
        dto.overbookingConflictWithBookingId = null;
      }
      return dto;
    });

    /**
     * «Гость не приехал»: Booking still counts the no-show (booked > 0), so its nights would read «closed on the
     * channel» although RentAI sent a room for them — they are on sale. Not shown as closed (flag on only).
     */
    const noShowNightsByProperty = new Map<string, Set<string>>();
    if (this.noShowResell) {
      for (const b of bookings) {
        if (b.status !== 'NO_SHOW') continue;
        const set = noShowNightsByProperty.get(b.propertyId) ?? new Set<string>();
        for (const n of bookingNightKeys(b, tzByPropertyId.get(b.propertyId) ?? 'UTC')) set.add(n);
        noShowNightsByProperty.set(b.propertyId, set);
      }
    }

    const occupiedByProperty = new Map<string, Set<string>>();
    for (const r of reservations) {
      if (r.status === 'cancelled') continue;
      let set = occupiedByProperty.get(r.propertyId);
      if (!set) {
        set = new Set();
        occupiedByProperty.set(r.propertyId, set);
      }
      let cur = r.checkIn;
      while (cur < r.checkOut) {
        set.add(cur);
        cur = format(addDays(parseISO(`${cur}T12:00:00.000Z`), 1), 'yyyy-MM-dd');
      }
    }

    /** Sequential inventory overlay — only the visible 14-day window; sync paces Zodomus ≥10s/property. */
    const overlayByPropertyId = new Map<
      string,
      {
        blockedDays: string[];
        restrictions: OtaCalendarRestrictionHint[];
        nightlyPrices: Record<string, number>;
        nightlyPricesFrom: Record<string, number>;
        nightlyPricesFromOpen: Record<string, number>;
        nightlyPriceMeta: Record<string, OtaNightlyPriceMeta>;
        otaCurrency: string | null;
        ariUnavailable: boolean;
      }
    >();
    /** Stored Booking snapshot: one database read for all of them, no Zodomus call while the person waits. */
    const stored = this.ariSnapshot
      ? linked.filter(
          (p) => this.ariSnapshot!.enabledFor(p) && this.ariSnapshot!.covers(p, availabilityDateToExclusive),
        )
      : [];
    const storedMeta = new Map<
      string,
      { fetchedAt: string | null; pending: boolean; refreshing: boolean; stale: boolean }
    >();
    if (stored.length > 0) {
      try {
        const got = await this.ariSnapshot!.readOverlays(stored, fromYmd, availabilityDateToExclusive);
        for (const [id, v] of got) {
          overlayByPropertyId.set(id, v.overlay);
          storedMeta.set(id, { fetchedAt: v.fetchedAt, pending: v.pending, refreshing: v.refreshing, stale: v.stale });
        }
      } catch (e) {
        this.logger.warn(`calendar stored Booking snapshot read failed: ${String(e)}`);
      }
    }
    const live = linked.filter((p) => !storedMeta.has(p.id));
    if (live.length > 0) {
      for (const p of live) {
        try {
          const overlay = await this.zodomusSync.getInventoryOverlayForProperty(
            p,
            fromYmd,
            availabilityDateToExclusive,
          );
          overlayByPropertyId.set(p.id, overlay);
        } catch (e) {
          this.logger.warn(`calendar inventory overlay failed property=${p.id}: ${String(e)}`);
        }
      }
    }

    const propertyDtos: CalendarPropertyDto[] = properties.map((p) => {
      const zid = p.zodomusPropertyId?.trim() ?? null;
      const isLinked = this.zodomusSync.isPropertyZodomusLinked(p);
      const dto: CalendarPropertyDto = {
        uuid: p.id,
        title: p.name,
        currency: (p.currency?.trim().toUpperCase() || 'USD').slice(0, 3),
        zodomusLinked: isLinked || Boolean(zid) || (p.channelListings?.length ?? 0) > 0,
        zodomusPropertyId: zid,
        zodomusStatus: p.zodomusStatus ?? null,
        zodomusStatusDetail: p.zodomusStatusDetail ?? null,
      };

      if (isLinked) {
        const overlay = overlayByPropertyId.get(p.id) ?? {
          blockedDays: [],
          restrictions: [],
          nightlyPrices: {},
          nightlyPricesFrom: {},
          nightlyPricesFromOpen: {},
          nightlyPriceMeta: {},
          otaCurrency: null,
          ariUnavailable: true,
        };
        const localOcc = occupiedByProperty.get(p.id) ?? new Set();
        const resell = noShowNightsByProperty.get(p.id);
        dto.otaBlockedDays = overlay.blockedDays.filter((d) => !localOcc.has(d) && !resell?.has(d));
        dto.otaRestrictions = overlay.restrictions;
        dto.otaNightlyPrices = overlay.nightlyPrices;
        dto.otaNightlyPricesFrom = overlay.nightlyPricesFrom;
        dto.otaNightlyPricesFromOpen = overlay.nightlyPricesFromOpen;
        dto.otaNightlyPriceMeta = overlay.nightlyPriceMeta;
        dto.otaCurrency = overlay.otaCurrency;
        dto.ariUnavailable = overlay.ariUnavailable;
        const meta = storedMeta.get(p.id);
        if (meta) {
          dto.otaAriFetchedAt = meta.fetchedAt;
          dto.otaAriPending = meta.pending;
          dto.otaAriRefreshing = meta.refreshing;
          dto.otaAriStale = meta.stale;
        }
      }

      return dto;
    });

    /**
     * OTA rows often store totalPriceMinor=0 (Zodomus reservation.totalPrice="0").
     * Prefer cheapest eligible rack (NR-like "from") over Standard — closer to guest-paid
     * when ingest could not resolve rooms[].totalPrice. Never overwrite a positive CRM total.
     * Also fix weak USD currency on Warsaw listings and persist price/currency when we can.
     */
    const persistPatches: Array<{ id: string; totalPriceMinor?: number; currency?: string }> = [];
    for (const r of reservations) {
      if (!r.fromOta) continue;
      const prop = properties.find((p) => p.id === r.propertyId);
      const overlay = overlayByPropertyId.get(r.propertyId);
      const channelCur =
        overlay?.otaCurrency ??
        (prop
          ? resolveOtaChannelCurrency({
              propertyCurrency: prop.currency,
              timezone: prop.timezone,
            })
          : null);

      const bookingCur = (r.currency || '').trim().toUpperCase();
      const tz = prop?.timezone?.trim() || '';
      const warsaw = tz === 'Europe/Warsaw' || tz.startsWith('Europe/Warsaw');
      if (channelCur && (bookingCur === '' || (warsaw && bookingCur === 'USD'))) {
        if (r.currency !== channelCur) {
          r.currency = channelCur;
          persistPatches.push({ id: r.uuid, currency: channelCur });
        }
      }

      if (r.totalPrice > 0) continue;
      const fromSum = sumNightlyPriceMap(overlay?.nightlyPricesFrom, r.checkIn, r.checkOut);
      const stdSum = sumNightlyPriceMap(overlay?.nightlyPrices, r.checkIn, r.checkOut);
      const sum = fromSum ?? stdSum;
      if (sum != null && sum > 0) {
        r.totalPrice = sum;
        const minor = Math.round(sum * 100);
        const existing = persistPatches.find((p) => p.id === r.uuid);
        if (existing) {
          existing.totalPriceMinor = minor;
        } else {
          persistPatches.push({ id: r.uuid, totalPriceMinor: minor });
        }
      }
    }

    if (persistPatches.length > 0) {
      void Promise.allSettled(
        persistPatches.map(async (patch) => {
          const update: Partial<BookingEntity> = {};
          if (patch.totalPriceMinor != null) update.totalPriceMinor = patch.totalPriceMinor;
          if (patch.currency) update.currency = patch.currency;
          await this.bookingRepository.update(patch.id, update);
        }),
      ).then((results) => {
        const failed = results.filter((x) => x.status === 'rejected').length;
        if (failed > 0) {
          this.logger.warn(`calendar OTA price/currency persist: ${failed}/${persistPatches.length} failed`);
        }
      });
    }

    return { properties: propertyDtos, reservations };
  }

  /**
   * Full-tenant search for calendar filter / guest picker (not limited to the visible date window).
   * Mirrors frontend `reservationMatchesQuery` fields at SQL level.
   */
  async searchReservationsAcrossCalendar(
    userId: string,
    rawQuery: string,
  ): Promise<CalendarReservationDto[]> {
    const properties = await this.propertyService.findAllByOwner(userId);
    if (properties.length === 0) {
      return [];
    }
    const trimmed = rawQuery.trim().slice(0, 200);
    if (trimmed.length < 2) {
      return [];
    }
    /** Avoid user-supplied `%` / `_` widening LIKE patterns */
    const sanitized = trimmed.replace(/[%_\\]/g, '').slice(0, 120);
    if (sanitized.length < 2) {
      return [];
    }
    const propertyIds = properties.map((p) => p.id);
    const like = `%${sanitized.toLowerCase()}%`;
    const qCompact = sanitized.replace(/-/g, '').toLowerCase();

    const qb = this.bookingRepository
      .createQueryBuilder('b')
      .where('b.propertyId IN (:...propertyIds)', { propertyIds })
      .andWhere(
        new Brackets((wb) => {
          wb.where('LOWER(b.guestName) LIKE :like', { like })
            .orWhere("LOWER(COALESCE(b.guestEmail, '')) LIKE :like", { like })
            .orWhere("LOWER(COALESCE(b.guestPhone, '')) LIKE :like", { like })
            .orWhere("LOWER(COALESCE(b.notes, '')) LIKE :like", { like })
            .orWhere("LOWER(COALESCE(b.internalNotes, '')) LIKE :like", { like })
            .orWhere("LOWER(COALESCE(b.zodomusReservationId, '')) LIKE :like", { like });
          if (qCompact.length >= 4) {
            wb.orWhere("REPLACE(CAST(b.id AS text), '-', '') LIKE :idLike", {
              idLike: `%${qCompact}%`,
            });
          }
        }),
      )
      .orderBy('b.checkIn', 'DESC')
      .take(100);

    const bookings = await qb.getMany();
    const tzByPropertyId = new Map(properties.map((p) => [p.id, p.timezone || 'UTC']));
    const propById = new Map(properties.map((p) => [p.id, p]));
    return bookings.map((b) =>
      mapBookingToCalendarDto(
        b,
        tzByPropertyId.get(b.propertyId) ?? 'UTC',
        propById.get(b.propertyId),
        this.noShowResell,
      ),
    );
  }
}

export function mapBookingToCalendarDto(
  b: BookingEntity,
  propertyTimezone: string,
  property?: PropertyEntity | null,
  noShowResell = false,
): CalendarReservationDto {
  let currency = (b.currency || '').trim().toUpperCase();
  if (b.zodomusReservationId?.trim() && property) {
    const channelCur = resolveOtaChannelCurrency({
      propertyCurrency: property.currency,
      timezone: property.timezone,
    });
    const tz = property.timezone?.trim() || '';
    const warsaw = tz === 'Europe/Warsaw' || tz.startsWith('Europe/Warsaw');
    if (!/^[A-Z]{3}$/.test(currency) || (warsaw && currency === 'USD')) {
      currency = channelCur;
    }
  }
  if (!/^[A-Z]{3}$/.test(currency)) {
    currency = 'USD';
  }

  return {
    uuid: b.id,
    externalId: b.zodomusReservationId?.trim() || b.id,
    fromOta: Boolean(b.zodomusReservationId?.trim()),
    propertyId: b.propertyId,
    guestName: b.guestName,
    guestEmail: b.guestEmail?.trim() ? b.guestEmail.trim() : null,
    guestPhone: b.guestPhone?.trim() ? b.guestPhone.trim() : null,
    guestsCount:
      b.guestsCount != null && Number.isFinite(Number(b.guestsCount)) && Number(b.guestsCount) > 0
        ? Math.round(Number(b.guestsCount))
        : null,
    guestsAdults:
      b.guestsAdults != null && Number.isFinite(Number(b.guestsAdults)) && Number(b.guestsAdults) >= 0
        ? Math.round(Number(b.guestsAdults))
        : null,
    guestsChildren:
      b.guestsChildren != null && Number.isFinite(Number(b.guestsChildren)) && Number(b.guestsChildren) >= 0
        ? Math.round(Number(b.guestsChildren))
        : null,
    notes: b.notes?.trim() ? b.notes.trim() : null,
    internalNotes: b.internalNotes?.trim() ? b.internalNotes.trim() : null,
    paymentStatus:
      b.paymentStatus === 'partial' || b.paymentStatus === 'paid' ? b.paymentStatus : 'unpaid',
    otaPaymentHint: b.otaPaymentHint?.trim() ? b.otaPaymentHint.trim().slice(0, 512) : null,
    directSource: b.directSource?.trim() ? b.directSource.trim() : null,
    channel: calendarChannelFromBooking(b),
    status: mapBookingStatus(b.status as SharedBookingStatus),
    totalPrice: b.totalPriceMinor / 100,
    currency,
    checkIn: formatCalendarDayInTimezone(b.checkIn, propertyTimezone),
    checkOut: formatCalendarDayInTimezone(b.checkOut, propertyTimezone),
    chatThreadId: null,
    overbookingConflict: Boolean(b.overbookingConflict),
    overbookingConflictWithBookingId: b.overbookingConflictWithBookingId ?? null,
    noShow: b.status === 'NO_SHOW',
    // Only where Booking is connected: elsewhere nothing would go back on sale.
    noShowAction: !noShowResell || !property || !isNoShowLinked(property)
      ? null
      : canMarkNoShow(b, propertyTimezone)
        ? 'mark'
        : canUndoNoShow(b, propertyTimezone)
          ? 'undo'
          : null,
  };
}

export function calendarChannelFromBooking(b: Pick<BookingEntity, 'zodomusChannelId' | 'icalUid'>): CalendarBookingChannel {
  const zid = b.zodomusChannelId;
  if (zid == null) {
    // Imported by iCal: the event UID names the platform («…@airbnb.com», «…@booking.com»).
    const uid = b.icalUid?.trim().toLowerCase() ?? '';
    if (uid.endsWith('@airbnb.com')) return 'airbnb';
    if (uid.endsWith('@booking.com')) return 'booking';
    return 'direct';
  }
  if (zid === 1) return 'booking';
  if (zid === 3) return 'airbnb';
  return 'other';
}

/** The property sends rooms to Booking (Zodomus id or a channel row) — same test as the calendar's `zodomusLinked`. */
function isNoShowLinked(p: PropertyEntity): boolean {
  return Boolean(p.zodomusPropertyId?.trim()) || (p.channelListings?.length ?? 0) > 0;
}

function mapBookingStatus(s: SharedBookingStatus): CalendarBookingStatus {
  switch (s) {
    case 'PENDING':
      return 'pending';
    case 'CONFIRMED':
    case 'CHECKED_IN':
      return 'confirmed';
    case 'CHECKED_OUT':
      return 'cleaning';
    case 'CANCELLED':
    case 'DECLINED':
    case 'NO_SHOW':
      return 'cancelled';
    default:
      return 'pending';
  }
}
