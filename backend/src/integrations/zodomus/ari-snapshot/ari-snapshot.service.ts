import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { Between, In, LessThan, LessThanOrEqual, Repository } from 'typeorm';
import type { PropertyEntity } from '../../../property/entities/property.entity';
import { PropertyService } from '../../../property/property.service';
import { CalendarGateway } from '../../../calendar/calendar.gateway';
import { addDaysYmd, MAX_WINDOW_NIGHTS, splitWindows } from '../../../calendar-dates/calendar-dates.util';
import { todayInTz } from '../../../pricing/pricing-math.util';
import { AIRBNB_CHANNEL_ID } from '../airbnb/airbnb-pilot.util';
import { OVERLAY_PAST_DAYS } from '../zodomus-overlay-windows.util';
import { ZodomusService } from '../zodomus.service';
import { ZodomusSyncService, type CalendarOverlayValue } from '../zodomus-sync.service';
import { ZODOMUS_ARI_WRITTEN, type ZodomusAriWrittenEvent } from '../zodomus-ari-events';
import { OtaAriDayEntity } from './ota-ari-day.entity';
import { OtaAriSyncStateEntity } from './ota-ari-sync-state.entity';
import {
  dayRowsChanged,
  dayRowsToOverlay,
  failureBackoffMs,
  nightsOf,
  overlayToDayRows,
  parseIdList,
  pickDueJobs,
  type AriDayRow,
  type AriRefreshJob,
  type AriSnapshotTimings,
} from './ari-snapshot.util';

function toBool(v: unknown): boolean {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') return ['true', '1', 'yes'].includes(v.trim().toLowerCase());
  return false;
}

function num(v: unknown, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** What the calendar gets for one property from the stored snapshot. */
export type StoredOverlay = {
  overlay: CalendarOverlayValue;
  /** Oldest read among the nights shown from yesterday on (ISO), null when nothing is stored for them. */
  fetchedAt: string | null;
  /** Some nights the snapshot should hold are not read yet (new property, first run). */
  pending: boolean;
  /** RentAI just wrote to Booking for this property and the re-read has not finished yet. */
  refreshing: boolean;
  /** The nights shown are older than their normal refresh allows (Booking / Zodomus keeps failing). */
  stale: boolean;
};

/**
 * Booking snapshot (ZODOMUS_ARI_SNAPSHOT_ENABLED, off by default).
 *
 * The calendar used to ask Zodomus for every linked property while the person waited, one property per
 * ≥10 s — 5 properties ≈ 1 min, 50 ≈ 9 min. Now a background job reads Booking into ota_ari_days and the
 * calendar reads the table: it opens in a second whatever the number of properties.
 *
 * Reads, one GET /availability window (≤ 28 nights) at a time, through the calendar overlay gate and the
 * Zodomus client limiter:
 *  - near range (yesterday … today + NEAR_DAYS): every NEAR_REFRESH_MINUTES;
 *  - far range (… today + FAR_DAYS): every FAR_REFRESH_HOURS;
 *  - after RentAI writes to Booking for a property (prices, open/close, rooms for sale, promotions):
 *    its near range, DIRTY_DELAY after the last write.
 * A failed read keeps the stored nights (shown with their read time) and is retried with backoff.
 * Only read — nothing is ever sent to Booking from here. Airbnb is not read (as before).
 */
@Injectable()
export class AriSnapshotService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AriSnapshotService.name);
  private timer: NodeJS.Timeout | null = null;
  private startupTimer: NodeJS.Timeout | null = null;
  private soonTimer: NodeJS.Timeout | null = null;
  private running = false;
  private stopped = false;
  private lastCleanupDay: string | null = null;
  /** Properties whose state could not even be saved: skipped until this time (no Zodomus read every run). */
  private readonly memBackoffUntil = new Map<string, number>();
  /** Linked properties, briefly cached: a «send to Booking» is a burst of writes, each one an event. */
  private linkedCache: { at: number; list: PropertyEntity[] } | null = null;

  static readonly TICK_MS = 30_000;
  static readonly DIRTY_DELAY_MS = 15_000;
  /** After this long a write's re-read is no longer shown as «сверяем» (it failed; the banner comes back). */
  static readonly REFRESHING_MAX_MS = 5 * 60_000;
  /** Stored nights older than this are dropped once a day. */
  static readonly KEEP_PAST_DAYS = 60;
  static readonly LINKED_CACHE_MS = 60_000;

  constructor(
    private readonly zodomus: ZodomusService,
    private readonly sync: ZodomusSyncService,
    private readonly propertyService: PropertyService,
    private readonly calendarGateway: CalendarGateway,
    private readonly config: ConfigService,
    @InjectRepository(OtaAriDayEntity)
    private readonly dayRepo: Repository<OtaAriDayEntity>,
    @InjectRepository(OtaAriSyncStateEntity)
    private readonly stateRepo: Repository<OtaAriSyncStateEntity>,
  ) {}

  get enabled(): boolean {
    return this.zodomus.isEnabled && toBool(this.config.get('ZODOMUS_ARI_SNAPSHOT_ENABLED'));
  }

  /** The calendar reads this property from the snapshot (flag on, property linked and in the allowlist). */
  enabledFor(property: PropertyEntity): boolean {
    if (!this.enabled || !this.sync.isPropertyZodomusLinked(property)) return false;
    const allow = parseIdList(this.config.get('ZODOMUS_ARI_SNAPSHOT_PROPERTY_IDS'));
    return allow.size === 0 || allow.has(property.id);
  }

  private get nearDays(): number {
    return Math.max(14, num(this.config.get('ZODOMUS_ARI_SNAPSHOT_NEAR_DAYS'), 90));
  }

  private get farDays(): number {
    return Math.max(this.nearDays, num(this.config.get('ZODOMUS_ARI_SNAPSHOT_FAR_DAYS'), 365));
  }

  private get gapMs(): number {
    return Math.max(0, num(this.config.get('ZODOMUS_ARI_SNAPSHOT_GAP_MS'), 10_000));
  }

  private get timings(): AriSnapshotTimings {
    return {
      nearRefreshMs: Math.max(5, num(this.config.get('ZODOMUS_ARI_SNAPSHOT_NEAR_REFRESH_MINUTES'), 60)) * 60_000,
      farRefreshMs: Math.max(1, num(this.config.get('ZODOMUS_ARI_SNAPSHOT_FAR_REFRESH_HOURS'), 24)) * 3_600_000,
      dirtyDelayMs: AriSnapshotService.DIRTY_DELAY_MS,
    };
  }

  /** The snapshot holds this window (it ends within today + FAR_DAYS); further out the calendar reads live. */
  covers(property: PropertyEntity, toExclusive: string, now: Date = new Date()): boolean {
    return toExclusive <= addDaysYmd(todayInTz(property.timezone, now), this.farDays + 1);
  }

  /** [from, toExclusive) of a scope, in the property time zone. */
  rangeOf(property: PropertyEntity, scope: 'near' | 'far', now: Date = new Date()): { from: string; to: string } {
    const today = todayInTz(property.timezone, now);
    const nearEnd = addDaysYmd(today, this.nearDays);
    return scope === 'near'
      ? { from: addDaysYmd(today, -OVERLAY_PAST_DAYS), to: nearEnd }
      : { from: nearEnd, to: addDaysYmd(today, this.farDays) };
  }

  onModuleInit(): void {
    if (!this.enabled) {
      this.logger.log('Booking snapshot off (ZODOMUS_ARI_SNAPSHOT_ENABLED=false) — calendar reads Zodomus live');
      return;
    }
    this.logger.log(
      `Booking snapshot on: near ${this.nearDays} d, far ${this.farDays} d, gap ${this.gapMs} ms between reads`,
    );
    this.startupTimer = setTimeout(() => {
      this.startupTimer = null;
      void this.tick();
    }, 15_000);
    this.timer = setInterval(() => void this.tick(), AriSnapshotService.TICK_MS);
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.startupTimer) clearTimeout(this.startupTimer);
    if (this.soonTimer) clearTimeout(this.soonTimer);
    this.timer = null;
    this.startupTimer = null;
    this.soonTimer = null;
  }

  /** A Booking listing Zodomus sync has put on hold (repeated channel errors): not read until it is released. */
  private isOnHold(property: PropertyEntity, now: number): boolean {
    const rows = (property.channelListings ?? []).filter(
      (l) => l.otaPlatform?.zodomusChannelId != null && l.otaPlatform.zodomusChannelId !== AIRBNB_CHANNEL_ID,
    );
    if (rows.length === 0) return false;
    return rows.every((l) => l.zodomusSyncBlockedUntil != null && new Date(l.zodomusSyncBlockedUntil).getTime() > now);
  }

  private async linkedProperties(): Promise<PropertyEntity[]> {
    const now = Date.now();
    if (this.linkedCache && now - this.linkedCache.at < AriSnapshotService.LINKED_CACHE_MS) {
      return this.linkedCache.list;
    }
    const list = (await this.propertyService.findAllWithZodomus()).filter((p) => this.enabledFor(p));
    this.linkedCache = { at: now, list };
    return list;
  }

  /**
   * One background run: reads whatever is due, one job at a time, re-checking what is due after each job so a
   * fresh write to Booking jumps ahead of a long far-range pass. Never two runs at once.
   */
  async tick(): Promise<void> {
    if (this.running || this.stopped || !this.enabled) return;
    this.running = true;
    try {
      this.linkedCache = null;
      const now = Date.now();
      const properties = (await this.linkedProperties()).filter((p) => !this.isOnHold(p, now));
      const byId = new Map(properties.map((p) => [p.id, p]));
      await this.cleanupOnceADay();
      // Each job is a few reads at most; the cap only stops a runaway loop.
      for (let guard = 0; guard < byId.size * 3 + 5 && !this.stopped && this.enabled; guard++) {
        const ids = [...byId.keys()].filter((id) => (this.memBackoffUntil.get(id) ?? 0) <= Date.now());
        const states = await this.loadStates(ids);
        const job = pickDueJobs(ids, states, Date.now(), this.timings)[0];
        if (!job) break;
        const p = byId.get(job.propertyId)!;
        try {
          await this.refresh(p, job);
          this.memBackoffUntil.delete(p.id);
        } catch (e) {
          // Only a database failure gets here (Zodomus failures are recorded in the state).
          this.memBackoffUntil.set(p.id, Date.now() + failureBackoffMs(1));
          this.logger.warn(`Booking snapshot ${job.scope} property=${p.id}: ${String(e)}`);
        }
      }
    } catch (e) {
      this.logger.warn(`Booking snapshot run failed: ${String(e)}`);
    } finally {
      this.running = false;
    }
  }

  private async loadStates(ids: string[]): Promise<Map<string, OtaAriSyncStateEntity>> {
    if (ids.length === 0) return new Map();
    const rows = await this.stateRepo.find({ where: { propertyId: In(ids) } });
    return new Map(rows.map((r) => [r.propertyId, r]));
  }

  /** Reads one scope of one property window by window; stores each window as soon as it is read. */
  async refresh(property: PropertyEntity, job: AriRefreshJob): Promise<{ ok: boolean; changed: boolean }> {
    const startedAt = new Date();
    const before = await this.stateRepo.findOne({ where: { propertyId: property.id } });
    const answersWrite = job.scope === 'near' && before?.dirtyAt != null;
    const { from, to } = this.rangeOf(property, job.scope, startedAt);
    let changed = false;
    let error: string | null = null;
    if (from < to) {
      for (const w of splitWindows(from, to, MAX_WINDOW_NIGHTS)) {
        if (this.stopped) {
          error = 'stopped';
          break;
        }
        try {
          const overlay = await this.sync.fetchOverlayWindowPaced(
            property,
            w.dateFrom,
            w.dateToExclusive,
            this.gapMs,
          );
          if (!overlay) {
            error = 'property has no readable Booking channel';
            break;
          }
          if (overlay.ariUnavailable) {
            error = `Booking did not answer for ${w.dateFrom}…${w.dateToExclusive}`;
            break;
          }
          const rows = overlayToDayRows(property.id, w.dateFrom, w.dateToExclusive, overlay, new Date());
          if (await this.storeWindow(property.id, w.dateFrom, w.dateToExclusive, rows)) changed = true;
        } catch (e) {
          error = String(e);
          break;
        }
      }
    }
    await this.saveState(property.id, job.scope, startedAt, error, before?.failCount ?? 0);
    if (error) {
      this.logger.warn(`Booking snapshot ${job.scope} property=${property.id}: ${error}`);
    }
    // A re-read after a write always tells the page (even «nothing changed» / «failed»): it waits on it.
    if (changed || answersWrite) {
      this.calendarGateway.emitCalendarChanged({ propertyId: property.id, source: 'ota-ari-snapshot' });
    }
    return { ok: error == null, changed };
  }

  private async storeWindow(propertyId: string, from: string, toExclusive: string, rows: AriDayRow[]): Promise<boolean> {
    const old = await this.dayRepo.find({
      where: { propertyId, date: Between(from, addDaysYmd(toExclusive, -1)) },
    });
    const changed = dayRowsChanged(old, rows);
    for (let i = 0; i < rows.length; i += 200) {
      await this.dayRepo.upsert(rows.slice(i, i + 200), ['propertyId', 'date']);
    }
    return changed;
  }

  /**
   * Writes only the columns this read owns, so a write mark (markDirty) that lands meanwhile is never lost;
   * the mark is cleared only when it came before the read started.
   */
  private async saveState(
    propertyId: string,
    scope: 'near' | 'far',
    startedAt: Date,
    error: string | null,
    failCountBefore: number,
  ): Promise<void> {
    const patch: Partial<OtaAriSyncStateEntity> & { propertyId: string } = {
      propertyId,
      lastAttemptAt: new Date(),
    };
    if (error) {
      patch.failCount = failCountBefore + 1;
      patch.lastError = error.slice(0, 500);
    } else {
      patch.failCount = 0;
      patch.lastError = null;
      if (scope === 'near') patch.nearFetchedAt = startedAt;
      else patch.farFetchedAt = startedAt;
    }
    await this.stateRepo.upsert(patch, ['propertyId']);
    if (!error && scope === 'near') {
      await this.stateRepo.update({ propertyId, dirtyAt: LessThanOrEqual(startedAt) }, { dirtyAt: null });
    }
  }

  /**
   * RentAI wrote to Booking for this property: read its near range again soon. A write past the near range
   * also makes the far range due. Touches only these two columns.
   */
  async markDirty(property: PropertyEntity, lastNight?: string | null): Promise<void> {
    if (!this.enabledFor(property)) return;
    const patch: Partial<OtaAriSyncStateEntity> & { propertyId: string } = {
      propertyId: property.id,
      dirtyAt: new Date(),
    };
    // `lastNight` is the write's (usually exclusive) end: equal to the far start = nothing past the near range.
    if (lastNight && lastNight > this.rangeOf(property, 'far').from) patch.farFetchedAt = null;
    await this.stateRepo.upsert(patch, ['propertyId']);
    this.runSoon();
  }

  /**
   * A run right after the pause that follows the last write (each new write moves it), so the page shows what
   * was sent within ~half a minute instead of waiting for the next regular run. Only while the module runs.
   */
  private runSoon(): void {
    if (this.timer == null || this.stopped) return;
    if (this.soonTimer) clearTimeout(this.soonTimer);
    this.soonTimer = setTimeout(() => {
      this.soonTimer = null;
      void this.tick();
    }, AriSnapshotService.DIRTY_DELAY_MS + 500);
  }

  /** Every RentAI property behind this channel-side id (several may share one Booking property, by room). */
  @OnEvent(ZODOMUS_ARI_WRITTEN, { async: true })
  async onAriWritten(e: ZodomusAriWrittenEvent): Promise<void> {
    if (!this.enabled || e.channelId === AIRBNB_CHANNEL_ID || !e.externalPropertyId?.trim()) return;
    const ext = e.externalPropertyId.trim();
    try {
      const hit = (await this.linkedProperties()).filter(
        (p) => this.propertyService.getExternalListingIdForZodomusChannel(p, e.channelId) === ext,
      );
      for (const p of hit) await this.markDirty(p, e.lastNight ?? null);
    } catch (err) {
      this.logger.warn(`Booking snapshot: could not mark ${ext} for re-read: ${String(err)}`);
    }
  }

  /**
   * Stored Booking data for the calendar window [from, toExclusive) of these properties (all must pass
   * enabledFor). Two queries whatever the number of properties; no Zodomus call. Nights before yesterday are
   * left out, as the live read does (Booking does not serve them; stored ones would be days old).
   */
  async readOverlays(
    properties: PropertyEntity[],
    from: string,
    toExclusive: string,
    now: Date = new Date(),
  ): Promise<Map<string, StoredOverlay>> {
    const out = new Map<string, StoredOverlay>();
    if (properties.length === 0 || !(from < toExclusive)) return out;
    const ids = properties.map((p) => p.id);
    const rows = await this.dayRepo.find({
      where: { propertyId: In(ids), date: Between(from, addDaysYmd(toExclusive, -1)) },
    });
    const states = await this.loadStates(ids);
    const byProperty = new Map<string, OtaAriDayEntity[]>();
    for (const r of rows) {
      const list = byProperty.get(r.propertyId) ?? [];
      list.push(r);
      byProperty.set(r.propertyId, list);
    }
    const t = this.timings;
    const nowMs = now.getTime();
    for (const p of properties) {
      const today = todayInTz(p.timezone, now);
      const coverFrom = addDaysYmd(today, -OVERLAY_PAST_DAYS);
      const nearEnd = addDaysYmd(today, this.nearDays);
      const coverTo = addDaysYmd(today, this.farDays);
      const lo = from > coverFrom ? from : coverFrom;
      const own = (byProperty.get(p.id) ?? []).filter((r) => r.date >= lo);
      const have = new Set(own.map((r) => r.date));
      const hi = toExclusive < coverTo ? toExclusive : coverTo;
      const missing = lo < hi ? nightsOf(lo, hi).filter((d) => !have.has(d)).length : 0;
      const state = states.get(p.id);
      const failing = (state?.failCount ?? 0) > 0;
      let oldest: number | null = null;
      for (const r of own) {
        const at = new Date(r.fetchedAt).getTime();
        if (oldest == null || at < oldest) oldest = at;
      }
      // Late by twice the normal refresh of the part shown — or late at all while reads fail.
      // (A failure elsewhere does not flag a part that is still fresh.)
      const showsNear = own.some((r) => r.date < nearEnd);
      const showsFar = own.some((r) => r.date >= nearEnd);
      const nearAt = state?.nearFetchedAt ? new Date(state.nearFetchedAt).getTime() : 0;
      const farAt = state?.farFetchedAt ? new Date(state.farFetchedAt).getTime() : 0;
      const late = (at: number, every: number) => nowMs - at > 2 * every || (failing && nowMs - at > every);
      const stale =
        own.length > 0 && ((showsNear && late(nearAt, t.nearRefreshMs)) || (showsFar && late(farAt, t.farRefreshMs)));
      const dirtyAt = state?.dirtyAt ? new Date(state.dirtyAt).getTime() : null;
      const lastAttemptAt = state?.lastAttemptAt ? new Date(state.lastAttemptAt).getTime() : 0;
      // The re-read of the write itself failed → stop «сверяем», the «not sent» banner comes back.
      const reReadFailed = dirtyAt != null && failing && lastAttemptAt >= dirtyAt;
      out.set(p.id, {
        overlay: { ...dayRowsToOverlay(own), ariUnavailable: own.length === 0 && failing },
        fetchedAt: oldest == null ? null : new Date(oldest).toISOString(),
        pending: missing > 0 && !(own.length === 0 && failing),
        refreshing: dirtyAt != null && !reReadFailed && nowMs - dirtyAt < AriSnapshotService.REFRESHING_MAX_MS,
        stale,
      });
    }
    return out;
  }

  private async cleanupOnceADay(): Promise<void> {
    const day = new Date().toISOString().slice(0, 10);
    if (this.lastCleanupDay === day) return;
    this.lastCleanupDay = day;
    try {
      await this.dayRepo.delete({ date: LessThan(addDaysYmd(day, -AriSnapshotService.KEEP_PAST_DAYS)) });
    } catch (e) {
      this.logger.warn(`Booking snapshot cleanup failed: ${String(e)}`);
    }
  }
}
