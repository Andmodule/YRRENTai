import { BadRequestException, BadGatewayException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { addDays, isValid, parseISO } from 'date-fns';
import { BOOKING_STATUS, BOOKING_STATUSES_BLOCKING_AVAILABILITY } from '@rentai/shared';
import { BookingEntity } from '../../booking/entities/booking.entity';
import {
  calendarDayToInstantInTimezone,
  formatCalendarDayInTimezone,
} from '../../booking/booking-availability.util';
import { PropertyChannelListingEntity } from '../../property/entities/property-channel-listing.entity';
import type { PropertyEntity } from '../../property/entities/property.entity';
import { PropertyService } from '../../property/property.service';
import { CalendarGateway } from '../../calendar/calendar.gateway';
import { GuestService } from '../../guest/guest.service';
import { ZodomusService } from './zodomus.service';
import { ZodomusAvailabilityPushService } from './zodomus-availability-push.service';
import {
  deriveZodomusPropertyStatus,
  formatZodomusHttpException,
  isZodomusPermanentMisconfiguration,
  isZodomusReservationDownloadLimitError,
} from './zodomus-status.util';
import { applyOverbookingFlag as markOverbooking, clearOverbookingFlag } from './zodomus-overbooking.util';
import type { ZodomusReservation, ZodomusReservationQueueItem } from './zodomus.types';
import { ZODOMUS_BOOKING_FLOW } from './zodomus-booking-flow.constants';
import {
  collectOtaBlockedDays,
  collectOtaNightlyPriceMeta,
  collectOtaNightlyPrices,
  collectOtaNightlyPricesFrom,
  collectOtaNightlyPricesFromOpen,
  collectOtaRestrictionHints,
  evaluateStayAgainstInventory,
  extractZodomusInventoryDays,
  sumStayNightlyPrices,
  type OtaCalendarRestrictionHint,
  type OtaNightlyPriceMeta,
  type OtaStayInventoryResult,
} from './zodomus-inventory.util';
import {
  extractCurrencyFromZodomusPayload,
  normalizeCurrencyCode,
  resolveOtaChannelCurrency,
  resolveZodomusCurrency,
} from './zodomus-reservation-price.util';
import { buildRateNameMapFromRoomRates, pickPrimaryRateId } from './zodomus-room-rates.util';
import { overlayAvailabilityWindows, overlayReadStart } from './zodomus-overlay-windows.util';
import { todayInTz } from '../../pricing/pricing-math.util';
import { AIRBNB_CHANNEL_ID } from './airbnb/airbnb-pilot.util';
import { isNoShowResellEnabled, keepNoShowOnInbound } from '../../booking/booking-no-show.util';

/** Booking data the calendar shows for one property: closed nights, restrictions, prices (GET /availability). */
export type CalendarOverlayValue = {
  blockedDays: string[];
  restrictions: OtaCalendarRestrictionHint[];
  nightlyPrices: Record<string, number>;
  nightlyPricesFrom: Record<string, number>;
  /** Cheapest rate that is open for sale, per night. */
  nightlyPricesFromOpen: Record<string, number>;
  nightlyPriceMeta: Record<string, OtaNightlyPriceMeta>;
  /** ISO currency from ARI when Zodomus sends it (often null). */
  otaCurrency: string | null;
  /** True when every linked-channel ARI fetch failed (channel / IP / status). */
  ariUnavailable: boolean;
};

/** Zodomus queue status codes per official docs (inbound only — see ZODOMUS_BOOKING_FLOW). */
const QUEUE_STATUS = {
  NEW: 1,
  MODIFIED: 2,
  CANCELLED: 3,
} as const;

@Injectable()
export class ZodomusSyncService {
  private readonly logger = new Logger(ZodomusSyncService.name);

  /** GET /availability overlay cache — calendar polls every 60s; ARI need not. */
  private readonly availabilityOverlayCache = new Map<
    string,
    {
      at: number;
      value: {
        blockedDays: string[];
        restrictions: OtaCalendarRestrictionHint[];
        nightlyPrices: Record<string, number>;
        nightlyPricesFrom: Record<string, number>;
        nightlyPricesFromOpen: Record<string, number>;
        nightlyPriceMeta: Record<string, OtaNightlyPriceMeta>;
        otaCurrency: string | null;
        ariUnavailable: boolean;
      };
    }
  >();
  private static readonly AVAILABILITY_OVERLAY_TTL_MS = 10 * 60 * 1000;
  /**
   * Min gap between calendar overlay upstream fetches (one property at a time).
   * Prevents N linked properties from hitting Zodomus back-to-back on cold calendar load.
   */
  private static readonly OVERLAY_PROPERTY_GAP_MS = 10_000;
  /** Serializes overlay upstream so two calendar requests never fetch two properties at once. */
  private overlayUpstreamGate: Promise<void> = Promise.resolve();
  private lastOverlayUpstreamAt = 0;
  /** Skip POST /property-check when already active and checked within this window. */
  private static readonly PROPERTY_CHECK_MIN_INTERVAL_MS = 60 * 60 * 1000;

  constructor(
    private readonly zodomus: ZodomusService,
    private readonly propertyService: PropertyService,
    private readonly config: ConfigService,
    private readonly availabilityPush: ZodomusAvailabilityPushService,
    private readonly calendarGateway: CalendarGateway,
    private readonly guestService: GuestService,
    @InjectRepository(BookingEntity)
    private readonly bookingRepo: Repository<BookingEntity>,
    @InjectRepository(PropertyChannelListingEntity)
    private readonly listingRepo: Repository<PropertyChannelListingEntity>,
  ) {}

  private findListingByChannel(
    property: PropertyEntity,
    channelId: number,
  ): PropertyChannelListingEntity | null {
    for (const row of property.channelListings ?? []) {
      if (row.otaPlatform?.zodomusChannelId === channelId) return row;
    }
    return null;
  }

  private isListingBackoffActive(listing: PropertyChannelListingEntity): boolean {
    const until = listing.zodomusSyncBlockedUntil;
    return Boolean(until && until.getTime() > Date.now());
  }

  private async clearListingBackoff(listingId: string): Promise<void> {
    await this.listingRepo.update(
      { id: listingId },
      {
        zodomusSyncFailCount: 0,
        zodomusSyncBlockedUntil: null,
      },
    );
  }

  private async markListingFailure(
    listing: PropertyChannelListingEntity,
    err: unknown,
    permanent: boolean,
  ): Promise<{ failCount: number; blockedUntil: Date | null }> {
    const nextCount = (listing.zodomusSyncFailCount ?? 0) + 1;
    const now = Date.now();
    let blockedUntil: Date | null = null;

    if (permanent) {
      const mins = this.config.get<number>('ZODOMUS_SYNC_PERMANENT_BLOCK_MINUTES') ?? 1440;
      blockedUntil = new Date(now + mins * 60_000);
    } else if (nextCount >= 3) {
      const base = this.config.get<number>('ZODOMUS_SYNC_SOFT_BACKOFF_MINUTES') ?? 30;
      const scaled = Math.min(24 * 60, base * Math.pow(2, nextCount - 3));
      blockedUntil = new Date(now + scaled * 60_000);
    }

    await this.listingRepo.update(
      { id: listing.id },
      {
        zodomusSyncFailCount: nextCount,
        zodomusSyncBlockedUntil: blockedUntil,
        zodomusSyncLastError: formatZodomusHttpException(err).slice(0, 2000),
        zodomusSyncLastErrorAt: new Date(),
      },
    );
    return { failCount: nextCount, blockedUntil };
  }

  /**
   * Pull reservation queue for one property (must have `zodomusPropertyId`), upsert/cancel bookings.
   * @param force — заново GET /reservations и upsert даже если бронь уже помечена `zodomusSynced`.
   */
  async syncQueueForProperty(
    ownerUserId: string,
    internalPropertyId: string,
    channelId: number,
    force = false,
  ): Promise<{ processed: number; skipped: number; failed: number }> {
    if (!this.zodomus.isEnabled) {
      throw new BadRequestException('Zodomus is disabled');
    }
    const property = await this.propertyService.findOne(internalPropertyId, ownerUserId);
    return this.syncQueueRaw(property, channelId, force);
  }

  /**
   * Синхронизация очереди для всех объектов владельца с `zodomusPropertyId`.
   */
  async syncAllForUser(
    ownerUserId: string,
    channelId: number,
    force = false,
  ): Promise<{ processed: number; skipped: number; failed: number; propertiesTouched: number }> {
    if (!this.zodomus.isEnabled) {
      throw new BadRequestException('Zodomus is disabled');
    }
    const list = await this.propertyService.findAllByOwner(ownerUserId);
    return this.aggregateSync(list, channelId, force);
  }

  /**
   * Синхронизация очереди для всех объектов в системе (используется cron-сервисом).
   */
  async syncAllProperties(
    channelId: number,
    force = false,
  ): Promise<{ processed: number; skipped: number; failed: number; propertiesTouched: number }> {
    if (!this.zodomus.isEnabled) return { processed: 0, skipped: 0, failed: 0, propertiesTouched: 0 };
    const list = await this.propertyService.findAllWithZodomus();
    return this.aggregateSync(list, channelId, force);
  }

  /** SUPERADMIN: same as syncQueueForProperty but without owner scope. */
  async syncQueueForPropertyAdmin(
    internalPropertyId: string,
    channelId: number,
    force = false,
  ): Promise<{ processed: number; skipped: number; failed: number }> {
    if (!this.zodomus.isEnabled) {
      throw new BadRequestException('Zodomus is disabled');
    }
    const property = await this.propertyService.findByIdForAdmin(internalPropertyId);
    return this.syncQueueRaw(property, channelId, force);
  }

  /** SUPERADMIN: import summary for any property by id. */
  async importSummaryForPropertyAdmin(
    internalPropertyId: string,
    channelId: number,
  ): Promise<{ imported: number; failed: number }> {
    if (!this.zodomus.isEnabled) throw new BadRequestException('Zodomus is disabled');

    const property = await this.propertyService.findByIdForAdmin(internalPropertyId);
    const result = await this.importSummaryRaw(property, channelId, { skipAvailabilityPush: false });
    if (result.imported > 0 || result.failed > 0) {
      this.calendarGateway.emitCalendarChanged({ propertyId: property.id, source: 'import-summary:admin' });
    }
    return { imported: result.imported, failed: result.failed };
  }

  /**
   * Probe Zodomus via POST /property-check and persist `zodomusStatus`.
   * Do not infer Active from queue/summary success alone (queue can lag or mislead).
   */
  async refreshPropertyStatuses(opts: {
    channelId: number;
    properties: PropertyEntity[];
  }): Promise<{
    checked: number;
    results: Array<{
      propertyId: string;
      status: string | null;
      detail: string | null;
    }>;
  }> {
    if (!this.zodomus.isEnabled) {
      throw new BadRequestException('Zodomus is disabled');
    }
    const results: Array<{ propertyId: string; status: string | null; detail: string | null }> = [];
    for (const p of opts.properties) {
      const extId = this.propertyService.getExternalListingIdForZodomusChannel(p, opts.channelId);
      if (!extId) {
        await this.propertyService.setZodomusStatus(p.id, null, null);
        results.push({ propertyId: p.id, status: null, detail: null });
        continue;
      }
      const { status, detail } = await this.persistStatusFromPropertyCheck(
        p.id,
        opts.channelId,
        extId,
      );
      results.push({ propertyId: p.id, status, detail });
    }
    return { checked: results.length, results };
  }

  /**
   * Source of truth for CRM `zodomusStatus`: POST /property-check (not reservations-queue).
   * Skip when status is already `active` and checked within the last hour — queue/summary
   * used to call this on every pass (2× POST per channel).
   */
  private async persistStatusFromPropertyCheck(
    propertyId: string,
    channelId: number,
    extId: string,
  ): Promise<{ status: string; detail: string | null }> {
    // One status per property, and it is Booking's: an Airbnb check must not overwrite it (and POST
    // /property-check for Airbnb is refused by the client anyway).
    if (channelId === AIRBNB_CHANNEL_ID) return { status: 'active', detail: null };
    try {
      const existing = await this.propertyService.findByIdForAdmin(propertyId);
      const checkedAt = existing.zodomusStatusCheckedAt?.getTime() ?? 0;
      if (
        existing.zodomusStatus === 'active' &&
        checkedAt > 0 &&
        Date.now() - checkedAt < ZodomusSyncService.PROPERTY_CHECK_MIN_INTERVAL_MS
      ) {
        return { status: 'active', detail: existing.zodomusStatusDetail };
      }
    } catch {
      /* fall through to check */
    }

    try {
      await this.zodomus.checkProperty(channelId, extId);
      await this.propertyService.setZodomusStatus(propertyId, 'active', null);
      return { status: 'active', detail: null };
    } catch (e) {
      const detail = formatZodomusHttpException(e);
      const status = deriveZodomusPropertyStatus(detail);
      await this.propertyService.setZodomusStatus(propertyId, status, detail);
      return { status, detail };
    }
  }

  /**
   * Обработка одного входящего webhook-события от Zodomus.
   * status: 1=new, 2=modified, 3=cancelled.
   */
  async processWebhookEvent(
    zodomusPropertyId: string,
    channelId: number,
    reservationId: string,
    reservationStatus: number,
  ): Promise<void> {
    const property = await this.propertyService.findByZodomusPropertyId(zodomusPropertyId);
    if (!property) {
      this.logger.warn(`Webhook: no property found for zodomusPropertyId=${zodomusPropertyId}`);
      return;
    }

    const rid = String(reservationId ?? '').trim();
    if (!rid) return;

    // Inbound cancel only (ZODOMUS_BOOKING_FLOW.INBOUND_CANCEL) — no outbound reservation-write.
    if (reservationStatus === QUEUE_STATUS.CANCELLED) {
      const row = await this.cancelBookingByReservationId(rid);
      if (row) {
        this.availabilityPush.scheduleAvailabilityPush(property.id, {
          dateFromISO: row.checkIn.toISOString(),
          dateToISO: row.checkOut.toISOString(),
        });
        this.calendarGateway.emitCalendarChanged({
          propertyId: property.id,
          source: ZODOMUS_BOOKING_FLOW.INBOUND_CANCEL,
        });
      }
      return;
    }

    // status 1 (new) or 2 (modified): fetch full reservation and upsert
    try {
      const reservation = await this.zodomus.getReservation(channelId, rid, zodomusPropertyId);
      const existing = await this.bookingRepo.findOne({ where: { zodomusReservationId: rid } });
      const oldCheckIn = existing?.checkIn;
      const oldCheckOut = existing?.checkOut;

      await this.upsertBooking(property, channelId, reservation, existing, rid);
      const row = await this.bookingRepo.findOne({ where: { zodomusReservationId: rid } });
      if (row) { row.zodomusSynced = true; await this.bookingRepo.save(row); }
      
      let minDate = row?.checkIn || oldCheckIn;
      let maxDate = row?.checkOut || oldCheckOut;
      if (oldCheckIn && minDate && oldCheckIn < minDate) minDate = oldCheckIn;
      if (oldCheckOut && maxDate && oldCheckOut > maxDate) maxDate = oldCheckOut;

      this.availabilityPush.scheduleAvailabilityPush(property.id, minDate && maxDate ? {
        dateFromISO: minDate.toISOString(),
        dateToISO: maxDate.toISOString()
      } : undefined);
      this.calendarGateway.emitCalendarChanged({
        propertyId: property.id,
        source: ZODOMUS_BOOKING_FLOW.INBOUND_UPSERT,
      });
    } catch (e) {
      if (isZodomusReservationDownloadLimitError(e)) {
        const row = await this.bookingRepo.findOne({ where: { zodomusReservationId: rid } });
        if (row && row.propertyId === property.id) {
          row.zodomusSynced = true;
          await this.bookingRepo.save(row);
          this.logger.log(
            `Webhook: reservation ${rid} — GET limit (sandbox); local booking exists → marked synced.`,
          );
          this.availabilityPush.scheduleAvailabilityPush(property.id);
          this.calendarGateway.emitCalendarChanged({ propertyId: property.id, source: 'webhook:limit-skip' });
          return;
        }
      }
      this.logger.error(
        `Webhook upsert failed for reservation ${rid}: ${formatZodomusHttpException(e)}`,
      );
      throw e;
    }
  }

  /**
   * Импортирует активные брони через GET /reservations-summary (для онбординга объекта).
   */
  async importSummaryForProperty(
    ownerUserId: string,
    internalPropertyId: string,
    channelId: number,
  ): Promise<{ imported: number; failed: number }> {
    if (!this.zodomus.isEnabled) throw new BadRequestException('Zodomus is disabled');

    const property = await this.propertyService.findOne(internalPropertyId, ownerUserId);
    const result = await this.importSummaryRaw(property, channelId, { skipAvailabilityPush: false });
    if (result.imported > 0 || result.failed > 0) {
      this.calendarGateway.emitCalendarChanged({ propertyId: property.id, source: 'import-summary' });
    }
    return { imported: result.imported, failed: result.failed };
  }

  /**
   * Before CRM direct create / conflict-preview: drain reservations-queue only
   * so overlap checks see recent Booking.com changes.
   * GET /reservations-summary is onboarding-only (importSummary*) — never call it here.
   * Soft no-op when Zodomus is off or property has no external listing.
   * Hard-fail (502) when a linked channel returns API errors — do not create locally on stale data.
   */
  async pullLiveOtaBookingsForDirectBooking(
    property: PropertyEntity,
  ): Promise<{
    attempted: boolean;
    channels: number[];
    imported: number;
    queueProcessed: number;
    errors: string[];
  }> {
    if (!this.zodomus.isEnabled) {
      return { attempted: false, channels: [], imported: 0, queueProcessed: 0, errors: [] };
    }

    const channelIds = this.resolveLinkedZodomusChannelIds(property);
    if (channelIds.length === 0) {
      return { attempted: false, channels: [], imported: 0, queueProcessed: 0, errors: [] };
    }

    let queueProcessed = 0;
    const errors: string[] = [];

    for (const channelId of channelIds) {
      try {
        const queue = await this.syncQueueRaw(property, channelId, true);
        queueProcessed += queue.processed;
      } catch (e) {
        const detail = formatZodomusHttpException(e);
        errors.push(`queue ch=${channelId}: ${detail}`);
        this.logger.warn(
          `pullLiveOta (create/preview) queue failed property=${property.id} channel=${channelId}: ${detail}`,
        );
      }
    }

    if (queueProcessed > 0) {
      this.calendarGateway.emitCalendarChanged({
        propertyId: property.id,
        source: 'pull-live-before-direct',
      });
    }

    this.logger.log(
      `pullLiveOta before direct booking property=${property.id} channels=${channelIds.join(',')} queueProcessed=${queueProcessed} errors=${errors.length}`,
    );

    if (errors.length > 0) {
      throw new BadGatewayException({
        error: 'ZODOMUS_LIVE_PULL_FAILED',
        message: `Zodomus live OTA pull failed — local booking blocked: ${errors.join('; ')}`,
        upstream: 'zodomus',
        detail: errors.join('; '),
      });
    }

    return {
      attempted: true,
      channels: channelIds,
      imported: 0,
      queueProcessed,
      errors,
    };
  }

  /**
   * GET /availability for linked channels and evaluate stay vs inventory + restrictions.
   * No-op ok when Zodomus off or property not linked.
   */
  async assertStayAllowedByOtaInventory(
    property: PropertyEntity,
    checkIn: Date,
    checkOut: Date,
    nights: number,
  ): Promise<
    OtaStayInventoryResult & { checked: boolean; suggestedTotalMajor: number | null }
  > {
    if (!this.zodomus.isEnabled) {
      return { ok: true, checked: false, suggestedTotalMajor: null };
    }
    const channelIds = this.resolveLinkedZodomusChannelIds(property);
    if (channelIds.length === 0) {
      return { ok: true, checked: false, suggestedTotalMajor: null };
    }

    const tz = property.timezone?.trim() || 'UTC';
    const checkInYmd = formatCalendarDayInTimezone(checkIn, tz);
    const checkOutYmd = formatCalendarDayInTimezone(checkOut, tz);
    const errors: string[] = [];
    let suggestedTotalMajor: number | null = null;

    for (const channelId of channelIds) {
      const extId = this.propertyService.getExternalListingIdForZodomusChannel(property, channelId);
      if (!extId) continue;
      try {
        const preferRoomId = this.propertyService.getZodomusRoomIdForChannel(property, channelId);
        let preferRateId: string | null = null;
        let rateNamesById: Record<string, string> | null = null;
        try {
          const ratesRaw = await this.zodomus.getRoomRatesRaw(channelId, extId);
          preferRateId = pickPrimaryRateId(ratesRaw, preferRoomId);
          rateNamesById = buildRateNameMapFromRoomRates(ratesRaw);
        } catch {
          /* soft: fall back to cheapest open rate */
        }
        const raw = await this.zodomus.getAvailability(channelId, extId, checkInYmd, checkOutYmd);
        const days = extractZodomusInventoryDays(raw, {
          preferRoomId,
          preferRateId,
          rateNamesById,
        });
        if (suggestedTotalMajor == null) {
          suggestedTotalMajor = sumStayNightlyPrices(days, checkInYmd, checkOutYmd);
        }
        const result = evaluateStayAgainstInventory(days, checkInYmd, checkOutYmd, nights);
        if (!result.ok) {
          return { ...result, checked: true, suggestedTotalMajor };
        }
      } catch (e) {
        const detail = formatZodomusHttpException(e);
        errors.push(`availability ch=${channelId}: ${detail}`);
        this.logger.warn(
          `OTA inventory check failed property=${property.id} channel=${channelId}: ${detail}`,
        );
      }
    }

    if (errors.length > 0) {
      throw new BadGatewayException({
        error: 'ZODOMUS_AVAILABILITY_CHECK_FAILED',
        message: `Zodomus availability check failed — local booking blocked: ${errors.join('; ')}`,
        upstream: 'zodomus',
        detail: errors.join('; '),
      });
    }

    return { ok: true, checked: true, suggestedTotalMajor };
  }

  // RENTAI-PRICE-CACHE-RESET (2026-10-05) — begin.
  // After a successful OTA price push the calendar showed the old price for up to the cache TTL (10 min).
  // Only called from ZodomusController.pushRates. To revert: delete this method and that call
  // (or `git revert` the commit «fix(calendar): show pushed OTA price right away»).
  /**
   * Drops the cached calendar overlay of one property (all date windows). Makes no Zodomus call:
   * the next calendar load fetches it once, through the same paced gate as any other overlay.
   */
  invalidateCalendarOverlay(propertyId: string): number {
    let dropped = 0;
    for (const key of [...this.availabilityOverlayCache.keys()]) {
      if (key.startsWith(`${propertyId}:`)) {
        this.availabilityOverlayCache.delete(key);
        dropped++;
      }
    }
    return dropped;
  }
  // RENTAI-PRICE-CACHE-RESET — end.

  /**
   * Calendar overlay: blocked nights (avail=0/booked) + restriction hints from GET /availability.
   * Soft-fails per property/channel (returns empty overlay on errors).
   */
  async getInventoryOverlayForProperty(
    property: PropertyEntity,
    dateFromYmd: string,
    dateToYmd: string,
  ): Promise<{
    blockedDays: string[];
    restrictions: OtaCalendarRestrictionHint[];
    nightlyPrices: Record<string, number>;
    nightlyPricesFrom: Record<string, number>;
    /** Cheapest rate that is open for sale, per night. */
    nightlyPricesFromOpen: Record<string, number>;
    nightlyPriceMeta: Record<string, OtaNightlyPriceMeta>;
    /** ISO currency from ARI when Zodomus sends it (often null). */
    otaCurrency: string | null;
    /** True when every linked-channel ARI fetch failed (channel / IP / status). */
    ariUnavailable: boolean;
  }> {
    const empty = {
      blockedDays: [] as string[],
      restrictions: [] as OtaCalendarRestrictionHint[],
      nightlyPrices: {} as Record<string, number>,
      nightlyPricesFrom: {} as Record<string, number>,
      nightlyPricesFromOpen: {} as Record<string, number>,
      nightlyPriceMeta: {} as Record<string, OtaNightlyPriceMeta>,
      otaCurrency: null as string | null,
      ariUnavailable: false,
    };
    if (!this.zodomus.isEnabled) {
      return empty;
    }
    const channelIds = this.resolveLinkedZodomusChannelIds(property);
    if (channelIds.length === 0) {
      return empty;
    }

    // Nights long gone are not asked for (Booking refuses them); a range wholly in the past needs no call.
    const readFromYmd = overlayReadStart(dateFromYmd, todayInTz(property.timezone));
    if (readFromYmd >= dateToYmd) {
      return empty;
    }

    const cacheKey = `${property.id}:${dateFromYmd}:${dateToYmd}:${channelIds.join(',')}`;
    const cached = this.availabilityOverlayCache.get(cacheKey);
    if (cached && Date.now() - cached.at < ZodomusSyncService.AVAILABILITY_OVERLAY_TTL_MS) {
      return cached.value;
    }

    /** One property at a time; ≥10s since previous overlay upstream (shared across requests). */
    return this.runPacedOverlayUpstream(async () => {
      // Re-check cache after waiting — another request may have filled it.
      const again = this.availabilityOverlayCache.get(cacheKey);
      if (again && Date.now() - again.at < ZodomusSyncService.AVAILABILITY_OVERLAY_TTL_MS) {
        return again.value;
      }
      const value = await this.fetchOverlayUpstream(
        property,
        channelIds,
        overlayAvailabilityWindows(readFromYmd, dateToYmd),
      );
      this.availabilityOverlayCache.set(cacheKey, { at: Date.now(), value });
      return value;
    });
  }

  /**
   * One GET /availability window of one property for the stored Booking snapshot (ZODOMUS_ARI_SNAPSHOT_ENABLED),
   * through the same one-at-a-time gate as the calendar overlay, `gapMs` after the previous upstream read.
   * Null when the property has no readable channel (Zodomus off, not linked). The window must fit one request.
   */
  async fetchOverlayWindowPaced(
    property: PropertyEntity,
    dateFromYmd: string,
    dateToExclusiveYmd: string,
    gapMs: number,
  ): Promise<CalendarOverlayValue | null> {
    if (!this.zodomus.isEnabled) return null;
    const channelIds = this.resolveLinkedZodomusChannelIds(property);
    if (channelIds.length === 0) return null;
    return this.runPacedOverlayUpstream(
      () =>
        this.fetchOverlayUpstream(property, channelIds, [
          { dateFrom: dateFromYmd, dateToExclusive: dateToExclusiveYmd },
        ]),
      gapMs,
    );
  }

  /** Reads the overlay from Zodomus (no cache, no gate): room-rates + GET /availability per window, per channel. */
  private async fetchOverlayUpstream(
    property: PropertyEntity,
    channelIds: number[],
    windows: { dateFrom: string; dateToExclusive: string }[],
  ): Promise<CalendarOverlayValue> {
    const blocked = new Set<string>();
    const restrictions: OtaCalendarRestrictionHint[] = [];
    const nightlyPrices: Record<string, number> = {};
    const nightlyPricesFrom: Record<string, number> = {};
    const nightlyPricesFromOpen: Record<string, number> = {};
    const nightlyPriceMeta: Record<string, OtaNightlyPriceMeta> = {};
    const seenHint = new Set<string>();
    let otaCurrency: string | null = null;
    let attempted = 0;
    let succeeded = 0;

    for (const channelId of channelIds) {
      const extId = this.propertyService.getExternalListingIdForZodomusChannel(property, channelId);
      if (!extId) continue;
      attempted += 1;
      try {
        const preferRoomId = this.propertyService.getZodomusRoomIdForChannel(property, channelId);
        let preferRateId: string | null = null;
        let rateNamesById: Record<string, string> | null = null;
        try {
          const ratesRaw = await this.zodomus.getRoomRatesRaw(channelId, extId);
          preferRateId = pickPrimaryRateId(ratesRaw, preferRoomId);
          rateNamesById = buildRateNameMapFromRoomRates(ratesRaw);
        } catch (e) {
          this.logger.debug(
            `calendar overlay room-rates skip property=${property.id} ch=${channelId}: ${formatZodomusHttpException(e)}`,
          );
        }
        const days: ReturnType<typeof extractZodomusInventoryDays> = [];
        for (const w of windows) {
          const raw = await this.zodomus.getAvailability(channelId, extId, w.dateFrom, w.dateToExclusive);
          if (otaCurrency == null) {
            otaCurrency = resolveOtaChannelCurrency({
              fromAri: extractCurrencyFromZodomusPayload(raw),
              propertyCurrency: property.currency,
              timezone: property.timezone,
            });
          }
          days.push(...extractZodomusInventoryDays(raw, { preferRoomId, preferRateId, rateNamesById }));
        }
        const blockedDays = collectOtaBlockedDays(days);
        for (const d of blockedDays) blocked.add(d);
        this.logger.debug(
          `calendar overlay property=${property.id} ch=${channelId} ext=${extId} room=${preferRoomId ?? 'all'} days=${days.length} blocked=${blockedDays.length}`,
        );
        for (const h of collectOtaRestrictionHints(days)) {
          const key = `${h.date}:${h.kind}:${h.minStay ?? ''}`;
          if (seenHint.has(key)) continue;
          seenHint.add(key);
          restrictions.push(h);
        }
        // First linked channel wins per date (Booking.com channel typically).
        for (const [date, price] of Object.entries(collectOtaNightlyPrices(days))) {
          if (nightlyPrices[date] == null) nightlyPrices[date] = price;
        }
        for (const [date, price] of Object.entries(collectOtaNightlyPricesFrom(days))) {
          if (nightlyPricesFrom[date] == null) nightlyPricesFrom[date] = price;
        }
        for (const [date, price] of Object.entries(collectOtaNightlyPricesFromOpen(days))) {
          if (nightlyPricesFromOpen[date] == null) nightlyPricesFromOpen[date] = price;
        }
        for (const [date, meta] of Object.entries(collectOtaNightlyPriceMeta(days))) {
          if (nightlyPriceMeta[date] == null) nightlyPriceMeta[date] = meta;
        }
        succeeded += 1;
      } catch (e) {
        this.logger.warn(
          `calendar inventory overlay failed property=${property.id} channel=${channelId}: ${formatZodomusHttpException(e)}`,
        );
      }
    }

    const value = {
      blockedDays: [...blocked].sort(),
      restrictions,
      nightlyPrices,
      nightlyPricesFrom,
      nightlyPricesFromOpen,
      nightlyPriceMeta,
      otaCurrency,
      ariUnavailable: attempted > 0 && succeeded === 0,
    };
    return value;
  }

  /**
   * Ensures calendar ARI fetches are never concurrent and are spaced ≥10s apart
   * (one linked property per slot). Cache hits skip this gate. `gapOverrideMs`: the snapshot's own pause.
   */
  private async runPacedOverlayUpstream<T>(fn: () => Promise<T>, gapOverrideMs?: number): Promise<T> {
    const prev = this.overlayUpstreamGate;
    let release!: () => void;
    this.overlayUpstreamGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      const gapMs =
        gapOverrideMs ??
        this.config.get<number>('ZODOMUS_CALENDAR_OVERLAY_GAP_MS') ??
        ZodomusSyncService.OVERLAY_PROPERTY_GAP_MS;
      if (this.lastOverlayUpstreamAt > 0 && gapMs > 0) {
        const waitMs = gapMs - (Date.now() - this.lastOverlayUpstreamAt);
        if (waitMs > 0) {
          this.logger.debug(`calendar overlay pace: waiting ${waitMs}ms before next property`);
          await new Promise<void>((r) => setTimeout(r, waitMs));
        }
      }
      this.lastOverlayUpstreamAt = Date.now();
      return await fn();
    } finally {
      release();
    }
  }

  isPropertyZodomusLinked(property: PropertyEntity): boolean {
    return this.resolveLinkedZodomusChannelIds(property).length > 0;
  }

  // ── private helpers ──────────────────────────────────────────────────────────

  private resolveLinkedZodomusChannelIds(property: PropertyEntity): number[] {
    const ids = new Set<number>();
    for (const row of property.channelListings ?? []) {
      const ch = row.otaPlatform?.zodomusChannelId;
      if (typeof ch !== 'number' || !Number.isFinite(ch)) continue;
      // Airbnb (channel 3) is not read for direct bookings, the calendar overlay or the stay check: its
      // calendar is what RentAI sent there (src/airbnb); its bookings come by webhook and the channel cron.
      if (ch === AIRBNB_CHANNEL_ID) continue;
      if (this.propertyService.getExternalListingIdForZodomusChannel(property, ch)) {
        ids.add(ch);
      }
    }
    if (ids.size === 0 && property.zodomusPropertyId?.trim()) {
      ids.add(1);
    }
    return [...ids].sort((a, b) => a - b);
  }

  private async importSummaryRaw(
    property: PropertyEntity,
    channelId: number,
    opts: { skipAvailabilityPush: boolean },
  ): Promise<{ imported: number; failed: number }> {
    const extId = this.propertyService.getExternalListingIdForZodomusChannel(property, channelId);
    if (!extId) {
      throw new BadRequestException('Set an external listing id for this channel on the property');
    }

    let reservations;
    try {
      reservations = await this.zodomus.getReservationSummary(channelId, extId);
      await this.persistStatusFromPropertyCheck(property.id, channelId, extId);
    } catch (e) {
      const detail = formatZodomusHttpException(e);
      await this.propertyService.setZodomusStatus(
        property.id,
        deriveZodomusPropertyStatus(detail),
        detail,
      );
      throw e;
    }

    let imported = 0;
    let failed = 0;

    for (const res of reservations) {
      const rid = String(res.reservationId ?? res.id ?? '').trim();
      if (!rid) continue;
      try {
        const existing = await this.bookingRepo.findOne({ where: { zodomusReservationId: rid } });
        await this.upsertBooking(property, channelId, res, existing, rid);
        const row = await this.bookingRepo.findOne({ where: { zodomusReservationId: rid } });
        if (row) {
          row.zodomusSynced = true;
          await this.bookingRepo.save(row);
        }
        imported += 1;
      } catch (e) {
        failed += 1;
        this.logger.warn(`importSummary failed for ${rid}: ${String(e)}`);
      }
    }

    if (!opts.skipAvailabilityPush) {
      this.availabilityPush.scheduleAvailabilityPush(property.id);
    }

    return { imported, failed };
  }

  private async aggregateSync(
    list: PropertyEntity[],
    channelId: number,
    force: boolean,
  ): Promise<{ processed: number; skipped: number; failed: number; propertiesTouched: number }> {
    let processed = 0;
    let skipped = 0;
    let failed = 0;
    let propertiesTouched = 0;
    for (const p of list) {
      if (!this.propertyService.getExternalListingIdForZodomusChannel(p, channelId)) continue;
      const listing = this.findListingByChannel(p, channelId);
      if (listing && this.isListingBackoffActive(listing)) {
        skipped += 1;
        this.logger.warn(
          `syncAllProperties: listing ${listing.id} skipped until ${listing.zodomusSyncBlockedUntil?.toISOString()} (property ${p.id}, channel ${channelId})`,
        );
        continue;
      }
      propertiesTouched += 1;
      try {
        const r = await this.syncQueueRaw(p, channelId, force);
        processed += r.processed;
        skipped += r.skipped;
        failed += r.failed;
        if (listing && (listing.zodomusSyncFailCount > 0 || listing.zodomusSyncBlockedUntil)) {
          await this.clearListingBackoff(listing.id);
        }
      } catch (e) {
        failed += 1;
        const detail = formatZodomusHttpException(e);
        const permanent = isZodomusPermanentMisconfiguration(e);
        if (listing) {
          const state = await this.markListingFailure(listing, e, permanent);
          if (state.blockedUntil) {
            const mode = permanent ? 'PERMANENT' : 'BACKOFF';
            this.logger.warn(
              `syncAllProperties: listing ${listing.id} ${mode} until ${state.blockedUntil.toISOString()} (property ${p.id}, channel ${channelId}): ${detail}`,
            );
          } else {
            this.logger.warn(
              `syncAllProperties: listing ${listing.id} failed x${state.failCount} (property ${p.id}, channel ${channelId}): ${detail}`,
            );
          }
        } else {
          this.logger.warn(
            `syncAllProperties: legacy property ${p.id} failed on channel ${channelId}: ${detail}`,
          );
        }
      }
    }
    return { processed, skipped, failed, propertiesTouched };
  }

  /** Core queue loop — operates on a PropertyEntity directly (no ownerId needed). */
  private async syncQueueRaw(
    property: PropertyEntity,
    channelId: number,
    force: boolean,
  ): Promise<{ processed: number; skipped: number; failed: number }> {
    const extId = this.propertyService.getExternalListingIdForZodomusChannel(property, channelId);
    if (!extId) {
      throw new BadRequestException(
        'Set an external listing id for this channel on the property (Zodomus external id)',
      );
    }

    let queue;
    try {
      queue = await this.zodomus.getReservationQueue(channelId, extId);
    } catch (e) {
      const detail = formatZodomusHttpException(e);
      await this.propertyService.setZodomusStatus(
        property.id,
        deriveZodomusPropertyStatus(detail),
        detail,
      );
      throw e;
    }
    await this.persistStatusFromPropertyCheck(property.id, channelId, extId);
    let processed = 0;
    let skipped = 0;
    let failed = 0;
    /** GET /reservations limit path can save `zodomusSynced` without incrementing `processed`. */
    let calendarDirtyFromLimitSave = false;
    /** Widen delta push window when queue cancels/upserts change stay dates. */
    let pushMinDate: Date | undefined;
    let pushMaxDate: Date | undefined;

    const widenPushWindow = (from?: Date | null, to?: Date | null) => {
      if (from && (!pushMinDate || from < pushMinDate)) pushMinDate = from;
      if (to && (!pushMaxDate || to > pushMaxDate)) pushMaxDate = to;
    };

    for (const item of queue) {
      const rid = String(item.reservationId ?? item.id ?? '').trim();
      if (!rid) continue;

      const existing = await this.bookingRepo.findOne({ where: { zodomusReservationId: rid } });

      // status=3 (cancelled) — cancel immediately without GET /reservations
      if (this.queueItemIsCancelled(item)) {
        try {
          const cancelled = await this.cancelBookingByReservationId(rid);
          if (cancelled) {
            widenPushWindow(cancelled.checkIn, cancelled.checkOut);
            processed += 1;
          } else {
            skipped += 1;
          }
        } catch (e) {
          failed += 1;
          this.logger.warn(`Cancel failed for ${rid}: ${String(e)}`);
        }
        await this.pauseAfterQueueItem();
        continue;
      }

      if (!force && existing?.zodomusSynced) {
        skipped += 1;
        await this.pauseAfterQueueItem();
        continue;
      }

      try {
        // Calling GET /reservations automatically removes item from queue (no separate ACK needed)
        const reservation = await this.zodomus.getReservation(channelId, rid, extId);
        await this.upsertBooking(property, channelId, reservation, existing, rid);

        const row = await this.bookingRepo.findOne({ where: { zodomusReservationId: rid } });
        if (row) {
          row.zodomusSynced = true;
          await this.bookingRepo.save(row);
          widenPushWindow(existing?.checkIn, existing?.checkOut);
          widenPushWindow(row.checkIn, row.checkOut);
        }
        processed += 1;
      } catch (e) {
        if (isZodomusReservationDownloadLimitError(e)) {
          const row = await this.bookingRepo.findOne({ where: { zodomusReservationId: rid } });
          if (row && row.propertyId === property.id) {
            row.zodomusSynced = true;
            await this.bookingRepo.save(row);
            skipped += 1;
            calendarDirtyFromLimitSave = true;
            this.logger.log(
              `Zodomus: reservation ${rid} — GET /reservations limit reached (sandbox); local booking exists → marked synced, skipping re-fetch.`,
            );
          } else {
            skipped += 1;
            this.logger.warn(
              `Zodomus: reservation ${rid} — GET limit reached (sandbox) and no local booking for this property. Create new test reservations in Zodomus or use Import summary.`,
            );
          }
        } else {
          failed += 1;
          this.logger.warn(
            `Zodomus sync failed for reservation ${rid}: ${formatZodomusHttpException(e)}`,
          );
        }
      }
      await this.pauseAfterQueueItem();
    }

    /** Do not POST /availability on every empty queue poll — only when bookings actually changed (Zodomus / partner rate limits). */
    if (processed > 0 || calendarDirtyFromLimitSave) {
      this.availabilityPush.scheduleAvailabilityPush(
        property.id,
        pushMinDate && pushMaxDate
          ? { dateFromISO: pushMinDate.toISOString(), dateToISO: pushMaxDate.toISOString() }
          : undefined,
      );
      this.calendarGateway.emitCalendarChanged({ propertyId: property.id, source: 'sync-queue' });
    }

    return { processed, skipped, failed };
  }

  /** Throttle consecutive queue API calls (Zodomus / channel may reject bursts). */
  private async pauseAfterQueueItem(): Promise<void> {
    const ms = this.config.get<number>('ZODOMUS_QUEUE_ITEM_DELAY_MS') ?? 400;
    if (ms <= 0) return;
    await new Promise((r) => setTimeout(r, ms));
  }

  /** Returns true when the queue item signals a cancellation (numeric status=3 OR action string). */
  private queueItemIsCancelled(item: ZodomusReservationQueueItem): boolean {
    if (item.status === QUEUE_STATUS.CANCELLED) return true;
    const action = String(item.action ?? '').toLowerCase();
    return action.includes('cancel') || action.includes('delete');
  }

  private async cancelBookingByReservationId(rid: string): Promise<BookingEntity | null> {
    const row = await this.bookingRepo.findOne({ where: { zodomusReservationId: rid } });
    if (!row) {
      this.logger.log(`Cancel: reservation ${rid} not found in DB — skipped`);
      return null;
    }
    if (row.status === BOOKING_STATUS.CANCELLED) return row; // already cancelled
    row.status = BOOKING_STATUS.CANCELLED;
    row.zodomusSynced = true;
    clearOverbookingFlag(row);
    await this.bookingRepo.save(row);
    this.logger.log(`Cancelled booking ${row.id} (zodomusReservationId=${rid})`);
    return row;
  }

  /**
   * Detect another blocking booking that overlaps the inbound stay.
   * OTA bookings are still saved; conflict is flagged for the manager (source of truth = channel).
   */
  private async findInboundOverlap(
    propertyId: string,
    checkIn: Date,
    checkOut: Date,
    excludeBookingId?: string,
  ): Promise<BookingEntity | null> {
    const qb = this.bookingRepo
      .createQueryBuilder('b')
      .where('b.propertyId = :propertyId', { propertyId })
      .andWhere('b.status IN (:...blocking)', {
        blocking: [...BOOKING_STATUSES_BLOCKING_AVAILABILITY],
      })
      .andWhere('b.checkIn < :checkOut', { checkOut })
      .andWhere('b.checkOut > :checkIn', { checkIn });
    if (excludeBookingId) {
      qb.andWhere('b.id != :excludeId', { excludeId: excludeBookingId });
    }
    return qb.getOne();
  }

  private applyOverbookingFlag(row: BookingEntity, conflictWith: BookingEntity | null): void {
    markOverbooking(row, conflictWith);
    if (conflictWith) {
      this.logger.warn(
        `Overbooking: OTA reservation ${row.zodomusReservationId} overlaps booking ${conflictWith.id} (${conflictWith.guestName}) on property ${row.propertyId}`,
      );
    }
  }

  private async upsertBooking(
    property: PropertyEntity,
    channelId: number,
    raw: ZodomusReservation,
    existing: BookingEntity | null,
    queueReservationId: string,
  ): Promise<void> {
    const rid = String(raw.reservationId ?? raw.id ?? queueReservationId ?? '').trim();
    if (!rid) {
      this.logger.warn('Zodomus reservation without reservationId');
      return;
    }

    const guestName =
      [raw.guestFirstName, raw.guestLastName].filter(Boolean).join(' ').trim() ||
      String(raw.guestName ?? '').trim() ||
      'Guest';

    let checkIn = parseZodomusDate(raw.checkIn, property.timezone);
    let checkOut = parseZodomusDate(raw.checkOut, property.timezone);
    if (!checkIn) checkIn = new Date();
    if (!checkOut) checkOut = addDays(checkIn, 1);
    if (checkOut.getTime() <= checkIn.getTime()) checkOut = addDays(checkIn, 1);

    const resolvedMajor = Number(raw.totalPrice ?? 0);
    const totalMinor = Math.round((Number.isFinite(resolvedMajor) ? resolvedMajor : 0) * 100);
    const rooms = Array.isArray(raw.rooms) ? raw.rooms : undefined;
    const currencyFromPayload = resolveZodomusCurrency(
      raw as Record<string, unknown>,
      rooms,
      null,
      null,
    );
    const channelCurrency = resolveOtaChannelCurrency({
      fromAri: currencyFromPayload,
      propertyCurrency: property.currency,
      timezone: property.timezone,
    });
    const row =
      existing ??
      this.bookingRepo.create({
        propertyId: property.id,
        createdBy: property.ownerId,
        status: BOOKING_STATUS.PENDING,
        zodomusReservationId: rid,
        zodomusChannelId: channelId,
        zodomusSynced: false,
      });

    row.guestName = guestName;
    if (raw.guestEmail) row.guestEmail = raw.guestEmail;

    const phoneStr =
      raw.guestPhone != null && String(raw.guestPhone).trim() !== ''
        ? String(raw.guestPhone).trim()
        : undefined;
    if (raw.guestPhone !== undefined) {
      row.guestPhone = phoneStr;
    }

    // Booking.com guest proxy aliases are used for inbound email routing.
    const aliasRaw =
      raw.guestEmailAlias ??
      (raw as Record<string, unknown>).guest_email_alias ??
      (typeof raw.guestEmail === 'string' && raw.guestEmail.toLowerCase().includes('guest.booking.com')
        ? raw.guestEmail
        : undefined);
    if (aliasRaw != null) {
      const alias = String(aliasRaw).trim().toLowerCase();
      row.guestEmailAlias = alias.length > 0 ? alias.slice(0, 255) : null;
    }

    if (row.guestEmail?.trim() || row.guestPhone?.trim()) {
      try {
        const guest = await this.guestService.resolveOrCreate(
          property.ownerId,
          guestName,
          row.guestPhone,
          row.guestEmail,
        );
        row.guestId = guest.id;
      } catch (e) {
        this.logger.debug(`Zodomus upsert: guest CRM skip for ${rid}: ${String(e)}`);
      }
    }

    const gc = raw.guestsCount;
    if (gc !== undefined && gc !== null) {
      const n = Number(gc);
      if (Number.isFinite(n) && n > 0) {
        row.guestsCount = Math.min(999, Math.round(n));
      }
    }

    if (raw.guestBreakdownFromRoom === true) {
      const a = raw.guestAdults;
      const c = raw.guestChildren;
      if (a !== undefined && a !== null && Number.isFinite(Number(a))) {
        row.guestsAdults = Math.min(999, Math.max(0, Math.round(Number(a))));
      }
      if (c !== undefined && c !== null && Number.isFinite(Number(c))) {
        row.guestsChildren = Math.min(999, Math.max(0, Math.round(Number(c))));
      }
    } else if (raw.guestBreakdownFromRoom === false) {
      row.guestsAdults = undefined;
      row.guestsChildren = undefined;
    }

    if (raw.notes !== undefined) {
      const nt = raw.notes == null ? '' : String(raw.notes).trim();
      row.notes = nt.length > 0 ? nt : undefined;
    }

    row.checkIn = checkIn;
    row.checkOut = checkOut;
    /**
     * Prefer resolved Zodomus total when > 0. Do not wipe an existing CRM total with 0
     * (Booking.com often sends reservation.totalPrice="0" until rooms[] are resolved).
     */
    if (Number.isFinite(totalMinor) && totalMinor > 0) {
      row.totalPriceMinor = totalMinor;
    } else if (!existing || !(Number(existing.totalPriceMinor) > 0)) {
      row.totalPriceMinor = Number.isFinite(totalMinor) ? totalMinor : 0;
    }
    // Prefer OTA payload currency; never keep empty/default USD when channel is PLN (Warsaw).
    if (currencyFromPayload) {
      row.currency = currencyFromPayload;
    } else {
      const existingCode = normalizeCurrencyCode(existing?.currency ?? row.currency);
      const tz = property.timezone?.trim() || '';
      const warsaw = tz === 'Europe/Warsaw' || tz.startsWith('Europe/Warsaw');
      const existingIsWeakUsd = existingCode === 'USD' && warsaw;
      if (!existingCode || existingIsWeakUsd) {
        row.currency = channelCurrency;
      }
    }
    row.zodomusReservationId = rid;
    row.zodomusChannelId = channelId;
    row.zodomusSynced = false;
    // «Гость не приехал»: Booking still reports the booking as active — keep the manager's no-show.
    // Flag off: as before, the channel status wins.
    const inboundStatus = mapZodomusReservationStatus(raw.status);
    row.status =
      existing && isNoShowResellEnabled(this.config) ? keepNoShowOnInbound(row.status, inboundStatus) : inboundStatus;

    const hint = typeof raw.otaPaymentHint === 'string' ? raw.otaPaymentHint.trim().slice(0, 512) : '';
    row.otaPaymentHint = hint.length > 0 ? hint : null;

    if (
      row.status === BOOKING_STATUS.CANCELLED ||
      row.status === BOOKING_STATUS.DECLINED ||
      row.status === BOOKING_STATUS.NO_SHOW
    ) {
      this.applyOverbookingFlag(row, null);
    } else {
      const conflict = await this.findInboundOverlap(property.id, checkIn, checkOut, existing?.id);
      this.applyOverbookingFlag(row, conflict);
    }

    await this.bookingRepo.save(row);

    this.logger.debug(
      `Zodomus upsert reservationId=${rid}: email=${Boolean(row.guestEmail?.trim())} phone=${Boolean(row.guestPhone?.trim())} guestsCount=${row.guestsCount ?? '—'} adults=${row.guestsAdults ?? '—'} children=${row.guestsChildren ?? '—'} overbooking=${row.overbookingConflict}`,
    );
  }
}

function parseZodomusDate(raw: unknown, propertyTimezone: string): Date | null {
  if (raw == null || raw === '') return null;
  if (raw instanceof Date) return isValid(raw) ? raw : null;
  const s = String(raw).trim();
  // Pure calendar day from OTA → noon in property TZ (stable round-trip on calendar).
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    return calendarDayToInstantInTimezone(s, propertyTimezone);
  }
  // Date-only with time omitted variants like 2026-08-29T00:00:00 or 2026-08-29 00:00:00
  const dayOnly = s.match(/^(\d{4}-\d{2}-\d{2})(?:[T\s]00:00:00(?:\.0+)?(?:Z)?)?$/);
  if (dayOnly?.[1]) {
    return calendarDayToInstantInTimezone(dayOnly[1], propertyTimezone);
  }
  const d = parseISO(s);
  return isValid(d) ? d : null;
}

/**
 * Maps the reservation-level `status` field (string from GET /reservations body).
 * Queue-level numeric statuses (1/2/3) are handled separately in queueItemIsCancelled().
 */
function mapZodomusReservationStatus(raw: unknown): string {
  const s = String(raw ?? '').toLowerCase().trim();
  if (!s) return BOOKING_STATUS.PENDING;
  // numeric status string from reservation body
  if (s === '1') return BOOKING_STATUS.CONFIRMED;
  if (s === '2') return BOOKING_STATUS.CONFIRMED; // modified — still active
  if (s === '3') return BOOKING_STATUS.CANCELLED;
  // text-based status strings
  if (s.includes('cancel')) return BOOKING_STATUS.CANCELLED;
  if (s.includes('declin')) return BOOKING_STATUS.DECLINED;
  if (s.includes('confirm') || s.includes('ok') || s.includes('book') || s.includes('new')) {
    return BOOKING_STATUS.CONFIRMED;
  }
  return BOOKING_STATUS.PENDING;
}
